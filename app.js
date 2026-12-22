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
let found = store.get('ck.found', []).map(matchKey);
let unknown = store.get('ck.unknown', []).map(matchKey);
let collected = store.get('ck.collected', []);
let listSet = new Set(list.map(matchKey));
let foundSet = new Set(found);
let listLens = listLengths(list);
const settings = Object.assign({ find: 'imei1sn', res: '4k' }, store.get('ck.settings', {}));
if (settings.find === 'imei') settings.find = 'imei1'; // starší název
if (settings.find === 'imei1' && !store.get('ck.mig2', false)) { settings.find = 'imei1sn'; store.set('ck.settings', settings); } // nově: když není IMEI, vezme SN
store.set('ck.mig2', true);
let snSince = 0;              // od kdy je v záběru SN bez IMEI (režim „IMEI1, jinak SN“)

let mode = 'collect';
let cam = null;               // běžící kamera
let seen = new Map();         // kódy v záběru (klíč = text) {raw,norm,format,poly,ts,imei,role}
let pending = null;           // kód čekající na klepnutí (iOS nepustí kopírování bez klepnutí)
let autoBusy = false;
let blocked = new Set();      // už zkopírované kódy; znovu se berou, až zmizí ze záběru
let stage = 1;                // režim „IMEI1 potom SN“: 1 = čekáme IMEI1, 2 = čekáme SN
let lastImei1 = null;         // poslední zkopírované IMEI1 (podle něj hledáme SN na stejném štítku)
let photoItems = [];          // kódy z poslední fotky
let lastCopied = collected.length ? collected[collected.length - 1] : null;
const announced = new Map();  // kontrola: kdy naposled hlášen který kód

const ROLE_LABEL = { imei1: 'IMEI1', imei2: 'IMEI2', sn: 'SN', other: '' };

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
  return { raw, norm, format: r.format, poly: [q(p.topLeft), q(p.topRight), q(p.bottomRight), q(p.bottomLeft)], imei: isImei(norm), ts: Date.now(), role: 'other' };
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

// ---------- co se má kopírovat ----------
// Vrátí kód, který je teď na řadě (podle nastavení a kroku), nebo null.
function chooseTarget(items, cx, cy) {
  const f = settings.find;
  if (f === 'all') return null;
  const imei1s = items.filter(i => i.role === 'imei1' && !blocked.has(i.raw));
  const sns = items.filter(i => i.role === 'sn' && !blocked.has(i.raw));
  if (f === 'imei1') return pickNearest(imei1s, cx, cy);
  if (f === 'sn') return pickNearest(sns, cx, cy);
  if (f === 'imei1sn') {
    // IMEI má vždy přednost; SN se vezme, až když je SN v záběru 2 s a žádný IMEI se nenašel
    if (items.some(i => i.imei)) { snSince = 0; return pickNearest(imei1s, cx, cy); }
    const s = pickNearest(sns, cx, cy);
    if (!s) { snSince = 0; return null; }
    if (!snSince) snSince = Date.now();
    return Date.now() - snSince >= 2000 ? s : null;
  }
  if (stage === 1) return pickNearest(imei1s, cx, cy);
  const ref = lastImei1 ? polyCenter(lastImei1.poly) : { x: cx, y: cy };
  return pickNearest(sns, ref.x, ref.y);
}

function idleStatus() {
  const f = settings.find;
  if (f === 'all') return ['Klepni na rámeček kódu', 'Namiř na štítek'];
  if (f === 'sn') return ['Hledám SN…', 'Namiř na štítek'];
  if (f === 'imei1sn') return ['Hledám IMEI1…', 'Když IMEI není, vezmu SN. Namiř na štítek'];
  if (f === 'both') return stage === 2 ? ['IMEI1 hotovo → teď SN', 'Namiř na SN na štítku'] : ['Hledám IMEI1…', 'Pak SN. Namiř na štítek'];
  return ['Hledám IMEI1…', 'Namiř na štítek'];
}

function hasTarget(items) {
  if (!cam) return items.length > 0;
  if (cam.mode === 'check') return items.some(i => listSet.has(matchKey(i.norm)));
  const f = settings.find;
  if (f === 'imei1' || f === 'imei1sn') return items.some(i => i.imei);
  if (f === 'sn') return items.some(isSnLike);
  if (f === 'both') return items.some(i => i.imei || isSnLike(i));
  return items.length > 0;
}

// ---------- záložky a umístění náhledu ----------
function showMode(m) {
  mode = m;
  $('tabCheck').classList.toggle('on', m === 'check');
  $('tabCollect').classList.toggle('on', m === 'collect');
  $('viewCheck').classList.toggle('hidden', m !== 'check');
  $('viewCollect').classList.toggle('hidden', m !== 'collect');
  $('tabRecv').classList.toggle('on', m === 'recv');
  $('viewRecv').classList.toggle('hidden', m !== 'recv');
  stopCam();
  if (m === 'recv' && typeof startRecv === 'function' && !(typeof es !== 'undefined' && es)) startRecv();
}
$('tabCheck').onclick = () => showMode('check');
$('tabCollect').onclick = () => showMode('collect');
$('tabRecv').onclick = () => showMode('recv');

// ---------- kamera ----------
function resetCollectState() {
  pending = null; blocked = new Set(); stage = 1; lastImei1 = null; photoItems = []; snSince = 0;
  updateStageButton();
}

async function stopCam() {
  const c = cam; cam = null;
  pending = null; blocked = new Set();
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
  const idle = m === 'check' ? ['Hledám kód…', 'Namiř na kód'] : idleStatus();
  setStatus(statusEl, 'info', idle[0], idle[1]);
  loop(cam);
}
$('btnCamCheck').onclick = () => (cam && cam.mode === 'check' ? stopCam() : startCam('check'));
$('btnCamCollect').onclick = () => (cam && cam.mode === 'collect' ? stopCam() : (resetCollectState(), startCam('collect')));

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

function onFrame(items, vw, vh, ms, used) {
  const now = Date.now();
  items.forEach(it => {
    if (!seen.has(it.raw)) log('NOVÝ kód:', it.format, it.raw, it.imei ? '(IMEI)' : '', '[' + used + ']');
    seen.set(it.raw, it);
  });
  seen.forEach((it, k) => { if (now - it.ts > 1000) seen.delete(k); });
  assignRoles(Array.from(seen.values()));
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
    return listLens.has(matchKey(it.norm).length) ? '#e5484d' : '#888';
  }
  if (it.role === 'imei1') return '#1db954';
  if (it.role === 'imei2') return '#2bb5a8';
  if (it.role === 'sn') return '#a78bfa';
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
    const rl = cam && cam.mode === 'collect' ? ROLE_LABEL[it.role] : '';
    const label = (rl ? rl + ' ' : '') + it.raw;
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
  log('klepnutí na kód', hit.raw, hit.role);
  copyNow(hit.raw).then(ok => afterCopy(hit, ok));
});

// Po pokusu o zkopírování: stav, historie, další krok.
function afterCopy(it, ok, pcOnly) {
  const el = $('statusCollect');
  if (!ok && typeof link !== 'undefined' && link.send && link.key) { ok = true; pcOnly = true; } // schránka telefonu selhala, ale na počítač se pošle
  if (!ok) { setStatus(el, 'no', 'Kopírování se nepovedlo', it.raw); log('kopírování selhalo:', it.raw); return; }
  pending = null; blocked.add(it.raw); addHistory(it.raw);
  let note = '';
  if (settings.find === 'both') {
    if (it.role === 'imei1') { stage = 2; lastImei1 = it; note = 'teď SN'; }
    else if (it.role === 'sn') { stage = 1; lastImei1 = null; note = 'hotovo, další telefon'; }
    updateStageButton();
  }
  const rl = ROLE_LABEL[it.role];
  setStatus(el, 'ok', (pcOnly ? '✓ ODESLÁNO NA POČÍTAČ' : '✓ ZKOPÍROVÁNO') + (rl ? ' ' + rl : ''), it.raw + (note ? '  → ' + note : ''));
  sound('ok'); log('zkopírováno:', it.raw, rl || '');
  if (typeof sendToPc === 'function') sendToPc(it.raw);
  if (!cam) offerNextFromPhoto();
}

function updateStageButton() {
  $('btnNextPhone').classList.toggle('hidden', settings.find !== 'both');
}
$('btnNextPhone').onclick = () => {
  stage = 1; lastImei1 = null; blocked = new Set(); pending = null;
  const idle = idleStatus(); setStatus($('statusCollect'), 'info', idle[0], idle[1]);
  log('další telefon: krok zpět na IMEI1');
};

// ---------- Kopírovat kód ----------
function updateCollect(vw, vh) {
  const el = $('statusCollect');
  blocked.forEach(r => { if (!seen.has(r)) blocked.delete(r); });
  if (pending && !seen.has(pending.raw)) { pending = null; const s = idleStatus(); setStatus(el, 'info', s[0], s[1]); }
  const items = Array.from(seen.values());
  const idle = () => { if (!pending && !blocked.size) { const s = idleStatus(); setStatus(el, 'info', items.length && settings.find === 'all' ? 'Klepni na rámeček kódu' : s[0], settings.find === 'all' && items.length ? items.length + ' kódů v záběru' : s[1]); } };
  if (settings.find === 'all') { idle(); return; }
  const t = chooseTarget(items, vw / 2, vh / 2);
  if (!t) { idle(); return; }
  if (autoBusy || pending) return;
  // Druhý krok (SN) se nikdy nekopíruje sám: v schránce je ještě IMEI1, které musíš nejdřív vložit.
  if (settings.find === 'both' && stage === 2) {
    pending = t;
    setStatus(el, 'ok', '✓ IMEI1 ve schránce', 'Vlož ho a klepni sem → zkopíruje SN ' + t.raw);
    log('čeká na klepnutí (SN):', t.raw);
    return;
  }
  // Posílání na počítač nečeká na schránku telefonu (iPhone ji bez klepnutí odmítne).
  if (typeof link !== 'undefined' && link.send && link.key) {
    tryClipboardAuto(t.raw);
    afterCopy(t, true, true);
    return;
  }
  autoBusy = true;
  const imeiCount = items.filter(i => i.role === 'imei1').length;
  const note = settings.find !== 'sn' && imeiCount > 1 && t.role === 'imei1' ? '  (nejblíž středu · klepni na jiný rámeček)' : '';
  tryClipboardAuto(t.raw).then(ok => {
    autoBusy = false;
    if (!cam || cam.mode !== 'collect') return;
    if (ok) { afterCopy(t, true); }
    else {
      pending = t;
      const rl = ROLE_LABEL[t.role];
      setStatus(el, 'ok', 'KLEPNI ZDE → ZKOPÍRUJ' + (rl ? ' ' + rl : ''), t.raw + note); sound('ok'); log('čeká na klepnutí:', t.raw, rl);
    }
  });
}

$('statusCollect').addEventListener('click', () => {
  if (!pending) return;
  const it = pending;
  copyNow(it.raw).then(ok => afterCopy(it, ok));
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
  const order = { imei1: 0, sn: 1, imei2: 2, other: 3 };
  items.slice().sort((a, b) => order[a.role] - order[b.role]).forEach(it => {
    const b = document.createElement('button');
    if (it.role === 'imei1') b.className = 'imei';
    b.textContent = it.raw;
    const s = document.createElement('small');
    s.textContent = (ROLE_LABEL[it.role] ? ROLE_LABEL[it.role] + ' · ' : '') + it.format + ' · klepni pro zkopírování';
    b.appendChild(s);
    b.onclick = () => { log('klepnutí na kandidáta', it.raw, it.role); copyNow(it.raw).then(ok => afterCopy(it, ok)); };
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
    const dims = { w: bmp.width * k, h: bmp.height * k };
    if (bmp.close) bmp.close();
    onPhotoItems(assignRoles(items), dims);
  } catch (e) {
    log('CHYBA foto:', e && (e.message || e));
    setStatus(statusEl, 'no', 'Fotku se nepodařilo přečíst', String(e && e.message || e));
  }
});

function onPhotoItems(items, dims) {
  if (mode === 'check') {
    $('cands').innerHTML = '';
    if (!items.length) { setStatus($('status'), 'no', 'Na fotce není žádný kód', 'Zkus blíž nebo ostřeji'); sound('no'); return; }
    const sts = items.map(i => checkScan(i.norm, listSet, foundSet));
    const anyHit = sts.some(r => r.status !== 'no');
    items.forEach((it, i) => {
      if (sts[i].status === 'no' && (anyHit || !listLens.has(matchKey(it.norm).length))) return;
      handleCheck(it.norm);
    });
    return;
  }
  resetCollectState();
  photoItems = items;
  photoItems.dims = dims;
  renderCandidates(items);
  if (!items.length) { setStatus($('statusCollect'), 'no', 'Na fotce není žádný kód', 'Zkus blíž, ostřeji nebo s lepším světlem'); sound('no'); return; }
  offerNextFromPhoto(true);
}

// Z fotky nabídne další kód ke zkopírování (jedním klepnutím), nebo ať vybere uživatel.
function offerNextFromPhoto(first) {
  const el = $('statusCollect');
  const items = photoItems;
  if (!items.length) return;
  const f = settings.find;
  const wantRole = f === 'sn' || (f === 'both' && stage === 2) || (f === 'imei1sn' && !items.some(i => i.role === 'imei1')) ? 'sn' : 'imei1';
  if (f === 'all') { setStatus(el, 'info', 'Našel jsem ' + items.length + ' kódů', 'Klepni na ten, který chceš zkopírovat'); if (first) sound('ok'); return; }
  const cand = items.filter(i => i.role === wantRole && !blocked.has(i.raw));
  const label = ROLE_LABEL[wantRole];
  if (cand.length === 1) {
    pending = cand[0];
    setStatus(el, 'ok', 'KLEPNI ZDE → ZKOPÍRUJ ' + label, cand[0].raw); if (first) sound('ok');
  } else if (cand.length > 1) {
    // víc štítků na fotce: vezmi ten, který je nejblíž středu, ostatní nech ke klepnutí
    const d = photoItems.dims || { w: 0, h: 0 };
    const best = (f === 'both' && stage === 2 && lastImei1) ? pickNearest(cand, polyCenter(lastImei1.poly).x, polyCenter(lastImei1.poly).y) : pickNearest(cand, d.w / 2, d.h / 2);
    pending = best;
    setStatus(el, 'ok', 'KLEPNI ZDE → ZKOPÍRUJ ' + label, best.raw + '  (nejblíž středu · jiný vyber níže)'); if (first) sound('ok');
  } else if (first) {
    setStatus(el, 'info', 'Na fotce nevidím ' + label, 'Vyber níže jiný kód, nebo vyfoť znovu blíž'); sound('no');
  } else {
    setStatus(el, 'ok', '✓ Hotovo', 'Další telefon: vyfoť znovu');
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
  if (r.status === 'ok') { found.push(r.key); foundSet.add(r.key); }
  if (r.status === 'no' && !unknown.includes(r.key)) unknown.push(r.key);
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
    if (sts[i] === 'no' && (anyHit || !listLens.has(matchKey(it.norm).length))) return; // jiný druh kódu nebo „soused“ nalezeného kódu
    const last = announced.get(it.norm) || 0;
    announced.set(it.norm, now);
    if (now - last > 2500) handleCheck(it.norm);
  });
}

function renderMissing() {
  const missing = list.filter(c => !foundSet.has(matchKey(c)));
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
  list = parsed; listSet = new Set(list.map(matchKey)); listLens = listLengths(list); found = []; foundSet = new Set(); unknown = []; announced.clear();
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
$('btnCopyMissing').onclick = () => copyNow(list.filter(c => !foundSet.has(matchKey(c))).join('\n')).then(ok => toast(ok ? 'Chybějící zkopírovány' : 'Kopírování se nepovedlo'));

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
$('optFind').onchange = () => {
  settings.find = $('optFind').value; store.set('ck.settings', settings);
  log('nastavení: kopírovat =', settings.find);
  seen = new Map(); resetCollectState();
  const idle = idleStatus(); if (!cam) setStatus($('statusCollect'), 'info', 'Připraveno', 'Spusť kameru nebo vyfoť štítek'); else setStatus($('statusCollect'), 'info', idle[0], idle[1]);
};
$('optRes').onchange = () => { settings.res = $('optRes').value; store.set('ck.settings', settings); log('nastavení: rozlišení =', settings.res, '(projeví se po novém spuštění kamery)'); };
$('btnCopyLog').onclick = () => copyNow(LOG.join('\n')).then(ok => toast(ok ? 'Log zkopírován' : 'Kopírování se nepovedlo'));
$('btnClearLog').onclick = () => { LOG.length = 0; $('logPre').textContent = ''; };

// ---------- start ----------
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCam(); });
window.addEventListener('resize', () => { if (cam) { try { drawOverlay(cam.video.videoWidth, cam.video.videoHeight); } catch (e) {} } });
log('stránka načtena | zabezpečený kontext:', window.isSecureContext, '| mediaDevices:', !!navigator.mediaDevices);
renderCheck();
renderCollect();
updateStageButton();
// dekodér se začne stahovat hned, ať je při prvním spuštění kamery připravený
initDecoder().catch(() => {});
