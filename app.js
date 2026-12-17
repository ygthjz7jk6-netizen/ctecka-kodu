// Čtečka kódů – DOM a kamera. Data zůstávají jen v tomto zařízení (localStorage).
const $ = id => document.getElementById(id);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* bez úložiště to jede dál */ } },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};

let list = store.get('ck.list', []);          // kódy ze seznamu
let found = store.get('ck.found', []);        // nalezené ze seznamu
let unknown = store.get('ck.unknown', []);    // naskenované, které v seznamu nejsou
let collected = store.get('ck.collected', []); // režim Sběr
let listSet = new Set(list);
let foundSet = new Set(found);

let mode = 'collect';
let scanner = null;
let camMode = null;
let lastCode = '', lastTime = 0;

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

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || 'Zkopírováno');
  } catch (e) {
    // záloha pro starší Safari
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) {}
    document.body.removeChild(ta);
    toast(ok ? (okMsg || 'Zkopírováno') : 'Kopírování se nepovedlo');
  }
}

function setStatus(el, cls, big, code) {
  el.className = 'status ' + cls;
  el.innerHTML = '';
  const b = document.createElement('div'); b.className = 'big'; b.textContent = big;
  const c = document.createElement('div'); c.className = 'code'; c.textContent = code || '';
  el.appendChild(b); el.appendChild(c);
}

// ---------- záložky ----------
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
  const s = scanner; scanner = null; camMode = null; pendingCopy = null;
  $('btnCamCheck').textContent = 'Spustit kameru';
  $('btnCamCollect').textContent = 'Spustit kameru';
  if (s) { try { await s.stop(); } catch (e) {} try { s.clear(); } catch (e) {} }
}

async function startCam(m) {
  await stopCam();
  if (typeof Html5Qrcode === 'undefined') { toast('Knihovna pro čtení se nenačetla'); return; }
  beep(1, 1); // odemkne zvuk na iOS po klepnutí
  const elId = m === 'check' ? 'readerCheck' : 'readerCollect';
  const s = new Html5Qrcode(elId, { verbose: false });
  try {
    await s.start(
      { facingMode: 'environment' },
      {
        fps: 12,
        videoConstraints: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        qrbox: (w, h) => ({ width: Math.floor(w * 0.92), height: Math.floor(Math.min(h, w) * 0.5) })
      },
      onDecode,
      () => {}
    );
    scanner = s; camMode = m;
    (m === 'check' ? $('btnCamCheck') : $('btnCamCollect')).textContent = 'Zastavit kameru';
  } catch (e) {
    const msg = String(e && e.message || e);
    toast(/denied|NotAllowed|Permission/i.test(msg) ? 'Povol kameru v nastavení Safari' : 'Kameru se nepodařilo spustit');
  }
}
$('btnCamCheck').onclick = () => (camMode === 'check' ? stopCam() : startCam('check'));
$('btnCamCollect').onclick = () => (camMode === 'collect' ? stopCam() : startCam('collect'));

function onDecode(text) {
  const code = normCode(text);
  if (!code) return;
  const now = Date.now();
  if (code === lastCode && now - lastTime < 1500) return; // jeden kód se neposílá pořád dokola
  lastCode = code; lastTime = now;
  if (camMode === 'check') handleCheck(code);
  else if (camMode === 'collect') handleCollect(code);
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
  renderCheck();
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
  list = parsed; listSet = new Set(list); found = []; foundSet = new Set(); unknown = [];
  saveCheck();
  $('listInfo').textContent = '';
  setStatus($('status'), 'info', 'Připraveno', 'Načteno ' + list.length + ' kódů. Spusť kameru.');
  renderCheck();
};

$('btnMissing').onclick = () => {
  const c = $('missingCard');
  c.classList.toggle('hidden');
  if (!c.classList.contains('hidden')) renderMissing();
};
$('btnCopyMissing').onclick = () => copyText(list.filter(c => !foundSet.has(c)).join('\n'), 'Chybějící zkopírovány');

$('btnManualToggle').onclick = () => $('manualCard').classList.toggle('hidden');
$('btnManualGo').onclick = () => {
  const code = normCode($('manualInput').value);
  if (!code) return;
  handleCheck(code); $('manualInput').value = '';
};

$('btnResetCheck').onclick = async () => {
  await stopCam();
  list = []; listSet = new Set(); found = []; foundSet = new Set(); unknown = [];
  store.del('ck.list'); store.del('ck.found'); store.del('ck.unknown');
  $('listInput').value = '';
  $('missingCard').classList.add('hidden');
  setStatus($('status'), 'info', 'Připraveno', 'Spusť kameru a namiř na kód');
  renderCheck();
};

// ---------- Sběr kódů ----------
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

let pendingCopy = null;

async function handleCollect(code) {
  const el = $('statusCollect');
  const isNew = !collected.includes(code);
  if (isNew) { collected.push(code); store.set('ck.collected', collected); renderCollect(); }
  // Nejdřív zkus zápis do schránky rovnou. iOS ho mimo klepnutí často odmítne.
  let copied = false;
  try { await navigator.clipboard.writeText(code); copied = true; } catch (e) {}
  if (copied) {
    setStatus(el, 'ok', '✓ ZKOPÍROVÁNO', code + (isNew ? '' : '  (už jsi měl)'));
    sound('ok');
    return;
  }
  // Záloha: kamera se zastaví a jedno klepnutí na zelený panel kód zkopíruje.
  pendingCopy = code;
  try { if (scanner) scanner.pause(true); } catch (e) {}
  setStatus(el, 'ok', 'KLEPNI → ZKOPÍRUJ', code);
  sound('ok');
}

$('statusCollect').onclick = async () => {
  if (!pendingCopy) return;
  const code = pendingCopy; pendingCopy = null;
  await copyText(code, 'Zkopírováno');
  setStatus($('statusCollect'), 'ok', '✓ ZKOPÍROVÁNO', code);
  lastCode = code; lastTime = Date.now();
  try { if (scanner) scanner.resume(); } catch (e) {}
};

$('btnCopyAll').onclick = () => collected.length ? copyText(collected.join('\n'), 'Zkopírováno ' + collected.length + ' kódů') : toast('Zatím nic není');
$('btnCopyLast').onclick = () => collected.length ? copyText(collected[collected.length - 1], 'Zkopírován poslední') : toast('Zatím nic není');
$('btnClearCollect').onclick = () => {
  if (collected.length && !confirm('Smazat všech ' + collected.length + ' kódů?')) return;
  collected = []; store.del('ck.collected'); renderCollect();
  setStatus($('statusCollect'), 'info', 'Připraveno', 'Spusť kameru a namiř na kód');
};
$('btnAddCollect').onclick = () => {
  const code = normCode($('manualCollect').value);
  if (!code) return;
  handleCollect(code); $('manualCollect').value = '';
};

// ---------- start ----------
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCam(); });
renderCheck();
renderCollect();
