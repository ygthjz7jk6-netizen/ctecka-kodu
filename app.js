// Čtečka kódů – DOM, kamera a čtení. Data zůstávají jen v tomto zařízení (localStorage).
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* bez úložiště to jede dál */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};

// ---------- log ----------
const LOG = [];
function log() {
  const line = new Date().toTimeString().slice(0, 8) + ' ' + Array.prototype.slice.call(arguments).join(' ');
  LOG.push(line);
  if (LOG.length > 500) LOG.shift();
  const pre = $('logPre');
  if (pre) { pre.textContent = LOG.join('\n'); pre.scrollTop = pre.scrollHeight; }
}
window.addEventListener('error', e => log('CHYBA', e.message, (e.filename || '').split('/').pop() + ':' + e.lineno));
window.addEventListener('unhandledrejection', e => log('CHYBA (promise)', e.reason && (e.reason.message || e.reason)));

// ---------- stav ----------
let list = store.get('ck.list', []);
let found = store.get('ck.found', []);
let unknown = store.get('ck.unknown', []);
let collected = store.get('ck.collected', []);
let listSet = new Set(list);
let foundSet = new Set(found);
let listLens = listLengths(list);
const settings = Object.assign({ find: 'imei', res: '4k' }, store.get('ck.settings', {}));

let mode = 'collect';
let cam = null;               // běžící kamera
let seen = new Map();         // kódy v záběru (klíč = text) {raw,norm,format,poly,ts,imei}
let pending = null;           // kód čekající na klepnutí (iOS nepustí kopírování bez klepnutí)
let lastAuto = null;          // poslední automaticky zkopírovaný kód
let autoBusy = false;
let lastCopied = collected.length ? collected[collected.length - 1] : null;
const announced = new Map();  // kontrola: kdy naposled hlášen který kód

// ---------- pomocné ----------
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 1800);
}

let audioCtx = null;
function beep(freq, ms, when) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq; o.type = 'sine'; g.gain.value = 0.25;
    o.connect(g); g.connect(audioCtx.destination);
    const t0 = audioCtx.currentTime + (when || 0);
    o.start(t0); o.stop(t0 + ms / 1000);
  } catch (e) {}
}
function sound(status) {
  if (status === 'ok') beep(1200, 120);
  else if (status === 'dup') { beep(800, 90); beep(800, 90, 0.15); }
  else if (status === 'no') beep(220, 450);
  else beep(1000, 100);
  if (navigator.vibrate) { try { navigator.vibrate(status === 'no' ? 300 : 80); } catch (e) {} }
}

function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) {}
  document.body.removeChild(ta);
  return ok;
}

// Volej přímo z klepnutí. Vrací Promise<boolean>.
function copyNow(text) {
  let p;
  try { p = navigator.clipboard.writeText(text); } catch (e) { p = Promise.reject(e); }
  return Promise.resolve(p).then(() => true, err => {
    log('clipboard.writeText selhal:', err && (err.name || err.message));
    return legacyCopy(text);
  });
}

// Pokus o zápis bez klepnutí (iOS často odmítne).
function tryClipboardAuto(text) {
  try { return Promise.resolve(navigator.clipboard.writeText(text)).then(() => true, () => false); }
  catch (e) { return Promise.resolve(false); }
}

function setStatus(el, cls, big, code) {
  el.className = 'status ' + cls;
  el.innerHTML = '';
  const b = document.createElement('div'); b.className = 'big'; b.textContent = big;
  const c = document.createElement('div'); c.className = 'code'; c.textContent = code || '';
  el.appendChild(b); el.appendChild(c);
}

function addHistory(raw) {
  lastCopied = raw;
  if (!collected.includes(raw)) { collected.push(raw); store.set('ck.collected', collected); }
  renderCollect();
}

// ---------- dekodér ----------
let decoderP = null;
function initDecoder() {
  if (decoderP) return decoderP;
  if (typeof ZXingWASM === 'undefined') { log('CHYBA: zxing-reader.iife.js se nenačetl'); return Promise.reject(new Error('dekodér chybí')); }
  const t0 = performance.now();
  decoderP = ZXingWASM.prepareZXingModule({
    overrides: { locateFile: (p, prefix) => (p.endsWith('.wasm') ? 'zxing_reader.wasm' : prefix + p) },
    fireImmediately: true
  }).then(m => { log('dekodér načten za', Math.round(performance.now() - t0), 'ms'); return m; })
    .catch(e => { decoderP = null; log('CHYBA načtení dekodéru:', e && (e.message || e)); throw e; });
  return decoderP;
}

const FORMATS_IMEI = ['Code128', 'Code39', 'EAN-13', 'ITF', 'Codabar'];
const FORMATS_ALL = FORMATS_IMEI.concat(['EAN-8', 'QRCode', 'DataMatrix']);
function readerOptions() {
  return {
    formats: settings.find === 'all' ? FORMATS_ALL : FORMATS_IMEI,
    maxNumberOfSymbols: 12, tryHarder: true, tryRotate: true, tryDownscale: true
  };
}

// Převede výsledek knihovny na naši položku; souřadnice vydělí měřítkem.
function toItem(r, k) {
  const p = r.position, q = pt => ({ x: pt.x / k, y: pt.y / k });
  const raw = String(r.text || '').trim();
  const norm = normCode(raw);
  return { raw, norm, format: r.format, poly: [q(p.topLeft), q(p.topRight), q(p.bottomRight), q(p.bottomLeft)], imei: isImei(norm), ts: Date.now() };
}

async function decodeImageData(img, k) {
  const res = await ZXingWASM.readBarcodes(img, readerOptions());
  return res.filter(r => r.isValid).map(r => toItem(r, k));
}

const grabCv = document.createElement('canvas');
const grabCx = grabCv.getContext('2d', { willReadFrequently: true });
function grab(source, sw, sh, scale) {
  const w = Math.round(sw * scale), h = Math.round(sh * scale);
  if (grabCv.width !== w || grabCv.height !== h) { grabCv.width = w; grabCv.height = h; }
  grabCx.imageSmoothingEnabled = true; grabCx.imageSmoothingQuality = 'high';
  grabCx.drawImage(source, 0, 0, w, h);
  return grabCx.getImageData(0, 0, w, h);
}

// ---------- záložky a umístění náhledu ----------
function showMode(m) {
  mode = m;
  $('tabCheck').classList.toggle('on', m === 'check');
  $('tabCollect').classList.toggle('on', m === 'collect');
  $('viewCheck').classList.toggle('hidden', m !== 'check');
  $('viewCollect').classList.toggle('hidden', m !== 'collect');
  stopCam();
}
$('tabCheck').onclick = () => showMode('check');
$('tabCollect').onclick = () => showMode('collect');

// ---------- kamera ----------
async function stopCam() {
  const c = cam; cam = null; pending = null; lastAuto = null;
  seen = new Map();
  $('btnCamCheck').textContent = 'Spustit kameru';
  $('btnCamCollect').textContent = 'Spustit kameru';
  $('viewer').classList.add('hidden');
  if (c) {
    try { c.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    try { c.video.pause(); c.video.srcObject = null; } catch (e) {}
    log('kamera zastavena');
  }
  clearOverlay();
}

async function startCam(m) {
  await stopCam();
  beep(1, 1); // odemkne zvuk na iOS po klepnutí
  const statusEl = m === 'check' ? $('status') : $('statusCollect');
  setStatus(statusEl, 'info', 'Startuji…', 'načítám čtečku a kameru');
  try { await initDecoder(); } catch (e) { setStatus(statusEl, 'no', 'Čtečka se nenačetla', String(e && e.message || e)); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus(statusEl, 'no', 'Kamera tu není dostupná', 'Otevři stránku v Safari přes https'); log('chybí mediaDevices'); return;
  }
  const want = settings.res === '4k' ? { w: 3840, h: 2160 } : { w: 1920, h: 1080 };
  const tries = [{ width: { ideal: want.w }, height: { ideal: want.h } }, { width: { ideal: 1920 }, height: { ideal: 1080 } }, {}];
  let stream = null;
  for (const t of tries) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: Object.assign({ facingMode: { ideal: 'environment' } }, t), audio: false });
      break;
    } catch (e) {
      log('getUserMedia selhalo:', e.name, e.message);
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') break;
    }
  }
  if (!stream) { setStatus(statusEl, 'no', 'Kamera se nespustila', 'Povol kameru pro Safari v nastavení'); return; }

  const video = $('video');
  video.srcObject = stream;
  try { await video.play(); } catch (e) { log('video.play selhalo:', e.name, e.message); }
  const track = stream.getVideoTracks()[0];
  const st = track.getSettings ? track.getSettings() : {};
  let caps = {};
  try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) {}
  log('kamera:', track.label || '?', '| nastavení:', JSON.stringify(st));
  log('možnosti kamery:', JSON.stringify({ zoom: caps.zoom, focusMode: caps.focusMode, torch: caps.torch, width: caps.width && caps.width.max, height: caps.height && caps.height.max }));
  log('UA:', navigator.userAgent);

  // plynulé ostření, pokud to prohlížeč umí
  if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) {
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); log('ostření: continuous'); }
    catch (e) { log('focusMode se nepodařilo nastavit:', e.message); }
  }
  setupTools(track, caps);

  const slot = m === 'check' ? $('slotCheck') : $('slotCollect');
  slot.appendChild($('viewer'));
  $('viewer').classList.remove('hidden');

  cam = { mode: m, stream, track, video, token: Symbol('cam'), frames: 0, ms: 0, lastLog: 0 };
  (m === 'check' ? $('btnCamCheck') : $('btnCamCollect')).textContent = 'Zastavit kameru';
  setStatus(statusEl, 'info', 'Hledám kód…', m === 'check' ? 'Namiř na kód' : 'Namiř na štítek s IMEI');
  loop(cam);
}
$('btnCamCheck').onclick = () => (cam && cam.mode === 'check' ? stopCam() : startCam('check'));
$('btnCamCollect').onclick = () => (cam && cam.mode === 'collect' ? stopCam() : startCam('collect'));

function setupTools(track, caps) {
  const tools = $('camTools'), zoom = $('zoom'), torch = $('btnTorch');
  let any = false;
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    zoom.min = caps.zoom.min; zoom.max = Math.min(caps.zoom.max, 6); zoom.step = caps.zoom.step || 0.1; zoom.value = caps.zoom.min;
    zoom.classList.remove('hidden');
    zoom.oninput = () => track.applyConstraints({ advanced: [{ zoom: Number(zoom.value) }] }).catch(e => log('zoom selhal:', e.message));
    any = true;
  } else zoom.classList.add('hidden');
  if (caps.torch) {
    let on = false;
    torch.classList.remove('hidden');
    torch.onclick = () => { on = !on; track.applyConstraints({ advanced: [{ torch: on }] }).catch(e => log('svítilna selhala:', e.message)); };
    any = true;
  } else torch.classList.add('hidden');
  tools.classList.toggle('hidden', !any);
}

async function loop(c) {
  let n = 0;
  while (cam === c) {
    const v = c.video;
    if (v.readyState < 2 || !v.videoWidth) { await sleep(80); continue; }
    const vw = v.videoWidth, vh = v.videoHeight;
    const t0 = performance.now();
    let items = [], used = '1x';
    try {
      items = await decodeImageData(grab(v, vw, vh, 1), 1);
      // Drobné kódy: když nic užitečného nenajdeme, zkusíme snímek zvětšený (střídavě 2× a 3×),
      // pokud to nepřekročí ~12 Mpx (limit plátna v iOS).
      if (!hasTarget(items)) {
        const k = n % 2 === 1 ? 2 : 3;
        if (vw * k * vh * k <= 12e6) {
          const up = await decodeImageData(grab(v, vw, vh, k), k);
          if (up.length) { used = k + 'x'; items = mergeItems(items, up); }
        }
      }
    } catch (e) { log('CHYBA čtení snímku:', e && (e.message || e)); await sleep(500); continue; }
    const ms = Math.round(performance.now() - t0);
    n++; c.frames = n; c.ms = ms;
    if (cam !== c) break;
    onFrame(items, vw, vh, ms, used);
    await sleep(0);
  }
}

function mergeItems(a, b) {
  const have = new Set(a.map(i => i.raw));
  return a.concat(b.filter(i => !have.has(i.raw)));
}

function hasTarget(items) {
  if (!cam) return items.length > 0;
  if (cam.mode === 'check') return items.some(i => listSet.has(i.norm));
  return settings.find === 'imei' ? items.some(i => i.imei) : items.length > 0;
}

function onFrame(items, vw, vh, ms, used) {
  const now = Date.now();
  items.forEach(it => {
    if (!seen.has(it.raw)) log('NOVÝ kód:', it.format, it.raw, it.imei ? '(IMEI)' : '', '[' + used + ']');
    seen.set(it.raw, it);
  });
  seen.forEach((it, k) => { if (now - it.ts > 1000) seen.delete(k); });
  if (cam.frames - cam.lastLog >= 20) {
    cam.lastLog = cam.frames;
    log('snímek', vw + '×' + vh, '| čtení', ms, 'ms (' + used + ') | v záběru', seen.size, 'kódů');
  }
  $('camMeta').textContent = vw + '×' + vh + ' · čtení ' + ms + ' ms · kódů v záběru: ' + seen.size;
  if (cam.mode === 'check') updateCheck(); else updateCollect(vw, vh);
  drawOverlay(vw, vh);
}

// ---------- náhled: rámečky ----------
function viewMap(vw, vh) {
  const wrap = $('video').getBoundingClientRect();
  const s = Math.min(wrap.width / vw, wrap.height / vh);
  return { s, ox: (wrap.width - vw * s) / 2, oy: (wrap.height - vh * s) / 2, w: wrap.width, h: wrap.height };
}
function clearOverlay() {
  const cv = $('overlay'); const x = cv.getContext('2d'); x.clearRect(0, 0, cv.width, cv.height);
}
function colorFor(it) {
  if (!cam) return '#888';
  if (cam.mode === 'check') {
    const r = checkScan(it.norm, listSet, foundSet);
    if (r.status === 'ok') return '#1db954';
    if (r.status === 'dup') return '#f5a524';
    return listLens.has(it.norm.length) ? '#e5484d' : '#888';
  }
  if (it.imei) return '#1db954';
  return settings.find === 'all' ? '#4c8dff' : '#888';
}
function drawOverlay(vw, vh) {
  const cv = $('overlay'), dpr = window.devicePixelRatio || 1;
  const m = viewMap(vw, vh);
  const W = Math.round(m.w * dpr), H = Math.round(m.h * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const x = cv.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, m.w, m.h);
  x.lineWidth = 3; x.font = '600 13px ui-monospace, Menlo, monospace'; x.textBaseline = 'bottom';
  seen.forEach(it => {
    const col = colorFor(it);
    x.strokeStyle = col; x.fillStyle = col;
    x.beginPath();
    it.poly.forEach((p, i) => { const px = m.ox + p.x * m.s, py = m.oy + p.y * m.s; if (i) x.lineTo(px, py); else x.moveTo(px, py); });
    x.closePath(); x.globalAlpha = 0.18; x.fill(); x.globalAlpha = 1; x.stroke();
    const b = polyBox(it.poly), lx = m.ox + b.x0 * m.s, ly = m.oy + b.y0 * m.s - 3;
    const label = (it.imei ? 'IMEI ' : '') + it.raw;
    const tw = x.measureText(label).width;
    x.globalAlpha = 0.85; x.fillStyle = '#000'; x.fillRect(lx, ly - 15, tw + 8, 17);
    x.globalAlpha = 1; x.fillStyle = col; x.fillText(label, lx + 4, ly);
  });
}

// Klepnutí na rámeček = zkopírovat ten kód (v záložce Kopírovat kód).
$('overlay').addEventListener('click', ev => {
  if (!cam || cam.mode !== 'collect') return;
  const v = cam.video, vw = v.videoWidth, vh = v.videoHeight;
  const r = $('overlay').getBoundingClientRect();
  const m = viewMap(vw, vh);
  const x = (ev.clientX - r.left - m.ox) / m.s, y = (ev.clientY - r.top - m.oy) / m.s;
  const hit = hitTest(Array.from(seen.values()), x, y, Math.max(20, Math.max(vw, vh) * 0.02));
  if (!hit) { log('klepnutí mimo kód', Math.round(x) + ',' + Math.round(y)); return; }
  log('klepnutí na kód', hit.raw);
  copyNow(hit.raw).then(ok => afterCopy(hit.raw, ok));
});

function afterCopy(raw, ok) {
  const el = $('statusCollect');
  if (ok) {
    pending = null; lastAuto = raw; addHistory(raw);
    setStatus(el, 'ok', '✓ ZKOPÍROVÁNO', raw); sound('ok'); log('zkopírováno:', raw);
  } else { setStatus(el, 'no', 'Kopírování se nepovedlo', raw); log('kopírování selhalo:', raw); }
}

// ---------- Kopírovat kód ----------
function updateCollect(vw, vh) {
  const el = $('statusCollect');
  if (lastAuto && !seen.has(lastAuto)) lastAuto = null;
  if (pending && !seen.has(pending.raw)) { pending = null; setStatus(el, 'info', 'Hledám kód…', 'Namiř na štítek s IMEI'); }
  const items = Array.from(seen.values());
  if (settings.find !== 'imei') {
    if (!lastAuto && !pending) setStatus(el, items.length ? 'info' : 'info', items.length ? 'Klepni na rámeček kódu' : 'Hledám kód…', items.length ? items.length + ' kódů v záběru' : 'Namiř na štítek');
    return;
  }
  const targets = items.filter(i => i.imei);
  if (!targets.length) {
    if (!lastAuto && !pending) setStatus(el, 'info', 'Hledám IMEI…', items.length ? 'Vidím ' + items.length + ' kódů, ale žádný není IMEI' : 'Namiř na štítek');
    return;
  }
  const best = pickNearest(targets, vw / 2, vh / 2);
  if (autoBusy || pending || best.raw === lastAuto) return;
  autoBusy = true;
  const note = targets.length > 1 ? '  (nejblíž středu · klepni na jiný rámeček)' : '';
  tryClipboardAuto(best.raw).then(ok => {
    autoBusy = false;
    if (!cam || cam.mode !== 'collect') return;
    if (ok) {
      lastAuto = best.raw; addHistory(best.raw);
      setStatus(el, 'ok', '✓ ZKOPÍROVÁNO IMEI', best.raw + note); sound('ok'); log('automaticky zkopírováno:', best.raw);
    } else {
      pending = best;
      setStatus(el, 'ok', 'KLEPNI ZDE → ZKOPÍRUJ', best.raw + note); sound('ok'); log('čeká na klepnutí:', best.raw);
    }
  });
}

$('statusCollect').addEventListener('click', () => {
  if (!pending) return;
  const raw = pending.raw;
  copyNow(raw).then(ok => afterCopy(raw, ok));
});

function renderCollect() {
  $('cntCollect').textContent = 'Historie (' + collected.length + ')';
  const ul = $('collectList'); ul.innerHTML = '';
  collected.slice().reverse().forEach(code => {
    const li = document.createElement('li');
    const sp = document.createElement('span'); sp.textContent = code;
    const b = document.createElement('button'); b.textContent = '✕'; b.setAttribute('aria-label', 'Smazat ' + code);
    b.onclick = () => { collected = collected.filter(c => c !== code); store.set('ck.collected', collected); renderCollect(); };
    li.appendChild(sp); li.appendChild(b); ul.appendChild(li);
  });
}
$('btnCopyAll').onclick = () => collected.length ? copyNow(collected.join('\n')).then(ok => toast(ok ? 'Zkopírováno ' + collected.length + ' kódů' : 'Kopírování se nepovedlo')) : toast('Zatím nic není');
$('btnCopyLast').onclick = () => lastCopied ? copyNow(lastCopied).then(ok => toast(ok ? 'Zkopírováno: ' + lastCopied : 'Kopírování se nepovedlo')) : toast('Zatím nic není');
$('btnClearCollect').onclick = () => {
  if (collected.length && !confirm('Smazat všech ' + collected.length + ' kódů?')) return;
  collected = []; store.del('ck.collected'); lastCopied = null; renderCollect();
};
$('btnAddCollect').onclick = () => {
  const code = $('manualCollect').value.trim();
  if (!code) return;
  copyNow(code).then(ok => { addHistory(code); toast(ok ? 'Zkopírováno' : 'Přidáno do historie'); });
  $('manualCollect').value = '';
};

// ---------- Foto z foťáku ----------
function renderCandidates(items) {
  const box = $('cands'); box.innerHTML = '';
  items.slice().sort((a, b) => (b.imei ? 1 : 0) - (a.imei ? 1 : 0)).forEach(it => {
    const b = document.createElement('button');
    if (it.imei) b.className = 'imei';
    b.textContent = it.raw;
    const s = document.createElement('small'); s.textContent = (it.imei ? 'IMEI · ' : '') + it.format + ' · klepni pro zkopírování';
    b.appendChild(s);
    b.onclick = () => { log('klepnutí na kandidáta', it.raw); copyNow(it.raw).then(ok => afterCopy(it.raw, ok)); };
    box.appendChild(b);
  });
}

$('photoIn').addEventListener('change', async ev => {
  const file = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  const statusEl = mode === 'check' ? $('status') : $('statusCollect');
  await stopCam();
  setStatus(statusEl, 'info', 'Čtu fotku…', Math.round(file.size / 1024) + ' kB');
  log('foto:', file.type, Math.round(file.size / 1024) + ' kB');
  try {
    await initDecoder();
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 4096 / Math.max(bmp.width, bmp.height));
    const t0 = performance.now();
    const items = await decodeImageData(grab(bmp, bmp.width, bmp.height, k), k);
    log('foto', bmp.width + '×' + bmp.height, '→ nalezeno', items.length, 'kódů za', Math.round(performance.now() - t0), 'ms:', items.map(i => i.format + ':' + i.raw).join(', '));
    if (bmp.close) bmp.close();
    onPhotoItems(items);
  } catch (e) {
    log('CHYBA foto:', e && (e.message || e));
    setStatus(statusEl, 'no', 'Fotku se nepodařilo přečíst', String(e && e.message || e));
  }
});

function onPhotoItems(items) {
  if (mode === 'check') {
    $('cands').innerHTML = '';
    if (!items.length) { setStatus($('status'), 'no', 'Na fotce není žádný kód', 'Zkus blíž nebo ostřeji'); sound('no'); return; }
    const sts = items.map(i => checkScan(i.norm, listSet, foundSet));
    const anyHit = sts.some(r => r.status !== 'no');
    items.forEach((it, i) => {
      const r = sts[i];
      if (r.status === 'no' && (anyHit || !listLens.has(it.norm.length))) return;
      handleCheck(it.norm);
    });
    return;
  }
  const el = $('statusCollect');
  renderCandidates(items);
  if (!items.length) { setStatus(el, 'no', 'Na fotce není žádný kód', 'Zkus blíž, ostřeji nebo s lepším světlem'); sound('no'); return; }
  const targets = items.filter(i => i.imei);
  if (settings.find === 'imei' && targets.length === 1) {
    pending = targets[0];
    setStatus(el, 'ok', 'KLEPNI ZDE → ZKOPÍRUJ', targets[0].raw); sound('ok');
  } else if (settings.find === 'imei' && targets.length > 1) {
    setStatus(el, 'info', 'Našel jsem ' + targets.length + ' IMEI', 'Klepni na to správné níže'); sound('ok');
  } else {
    setStatus(el, 'info', 'Našel jsem ' + items.length + ' kódů', 'Klepni na ten, který chceš zkopírovat'); sound('ok');
  }
}

// ---------- Kontrola podle seznamu ----------
function saveCheck() {
  store.set('ck.list', list); store.set('ck.found', found); store.set('ck.unknown', unknown);
}

function renderCheck() {
  const hasList = list.length > 0;
  $('scanCheck').classList.toggle('hidden', !hasList);
  $('listCard').classList.toggle('hidden', hasList);
  $('cntFound').textContent = 'Nalezeno ' + found.length + ' / ' + list.length;
  $('cntUnknown').textContent = unknown.length ? ('Mimo seznam: ' + unknown.length) : '';
  if (!$('missingCard').classList.contains('hidden')) renderMissing();
}

function handleCheck(code) {
  const r = checkScan(code, listSet, foundSet);
  if (r.status === 'ok') { found.push(r.code); foundSet.add(r.code); }
  if (r.status === 'no' && !unknown.includes(r.code)) unknown.push(r.code);
  saveCheck();
  const el = $('status');
  if (r.status === 'ok') setStatus(el, 'ok', '✓ V SEZNAMU', r.code);
  else if (r.status === 'dup') setStatus(el, 'dup', '⚠ UŽ NASKENOVÁNO', r.code);
  else setStatus(el, 'no', '✗ NENÍ V SEZNAMU', r.code);
  sound(r.status);
  log('kontrola', r.code, '→', r.status);
  renderCheck();
}

// Z kódů v záběru ohlásí ty, které patří do kontroly (jednou za 2,5 s na kód).
function updateCheck() {
  const now = Date.now();
  const items = Array.from(seen.values());
  const sts = items.map(it => checkScan(it.norm, listSet, foundSet).status);
  const anyHit = sts.some(s => s !== 'no');
  items.forEach((it, i) => {
    if (sts[i] === 'no' && (anyHit || !listLens.has(it.norm.length))) return; // jiný druh kódu nebo „soused“ nalezeného kódu
    const last = announced.get(it.norm) || 0;
    announced.set(it.norm, now);
    if (now - last > 2500) handleCheck(it.norm);
  });
}

function renderMissing() {
  const missing = list.filter(c => !foundSet.has(c));
  $('missingTitle').textContent = missing.length ? ('Chybí ' + missing.length + ' z ' + list.length) : 'Všechno nalezeno ✓';
  const ul = $('missingList'); ul.innerHTML = '';
  missing.forEach(c => { const li = document.createElement('li'); li.textContent = c; ul.appendChild(li); });
  $('btnCopyMissing').classList.toggle('hidden', !missing.length);
}

$('btnPaste').onclick = async () => {
  try { $('listInput').value = await navigator.clipboard.readText(); }
  catch (e) { toast('Vlož ručně: podrž prst v poli a dej Vložit'); }
};

$('btnLoad').onclick = () => {
  const parsed = parseList($('listInput').value);
  if (!parsed.length) {
    $('listInfo').textContent = 'Nenašel jsem žádné kódy (hledám 6+ znaků, písmena a čísla, aspoň jedna číslice).';
    return;
  }
  list = parsed; listSet = new Set(list); listLens = listLengths(list); found = []; foundSet = new Set(); unknown = []; announced.clear();
  saveCheck();
  $('listInfo').textContent = '';
  setStatus($('status'), 'info', 'Připraveno', 'Načteno ' + list.length + ' kódů. Spusť kameru.');
  log('seznam načten:', list.length, 'kódů');
  renderCheck();
};

$('btnMissing').onclick = () => {
  const c = $('missingCard');
  c.classList.toggle('hidden');
  if (!c.classList.contains('hidden')) renderMissing();
};
$('btnCopyMissing').onclick = () => copyNow(list.filter(c => !foundSet.has(c)).join('\n')).then(ok => toast(ok ? 'Chybějící zkopírovány' : 'Kopírování se nepovedlo'));

$('btnManualToggle').onclick = () => $('manualCard').classList.toggle('hidden');
$('btnManualGo').onclick = () => {
  const code = normCode($('manualInput').value);
  if (!code) return;
  handleCheck(code); $('manualInput').value = '';
};

$('btnResetCheck').onclick = async () => {
  await stopCam();
  list = []; listSet = new Set(); listLens = new Set(); found = []; foundSet = new Set(); unknown = []; announced.clear();
  store.del('ck.list'); store.del('ck.found'); store.del('ck.unknown');
  $('listInput').value = '';
  $('missingCard').classList.add('hidden');
  setStatus($('status'), 'info', 'Připraveno', 'Spusť kameru a namiř na kód');
  renderCheck();
};

// ---------- nastavení a log ----------
$('optFind').value = settings.find;
$('optRes').value = settings.res;
$('optFind').onchange = () => { settings.find = $('optFind').value; store.set('ck.settings', settings); log('nastavení: hledat =', settings.find); seen = new Map(); pending = null; lastAuto = null; };
$('optRes').onchange = () => { settings.res = $('optRes').value; store.set('ck.settings', settings); log('nastavení: rozlišení =', settings.res, '(projeví se po novém spuštění kamery)'); };
$('btnCopyLog').onclick = () => copyNow(LOG.join('\n')).then(ok => toast(ok ? 'Log zkopírován' : 'Kopírování se nepovedlo'));
$('btnClearLog').onclick = () => { LOG.length = 0; $('logPre').textContent = ''; };

// ---------- start ----------
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCam(); });
window.addEventListener('resize', () => { if (cam) { try { drawOverlay(cam.video.videoWidth, cam.video.videoHeight); } catch (e) {} } });
log('stránka načtena | zabezpečený kontext:', window.isSecureContext, '| mediaDevices:', !!navigator.mediaDevices);
renderCheck();
renderCollect();
// dekodér se začne stahovat hned, ať je při prvním spuštění kamery připravený
initDecoder().catch(() => {});
