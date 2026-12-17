// Přenos kódu z telefonu do počítače (a zápis do jeho schránky).
// Telefon pošle kód na vlastní předávací místo (server/relay.js) pod náhodným klíčem,
// stránka na počítači ten kanál poslouchá a kód zkopíruje do schránky.
const LINK_HOST = store.get('ck.host', 'https://theo-hp-elitedesk-800-g6-desktop-mini-pc.tail021030.ts.net/'); // vlastní předávací místo (server/relay.js)
const KEY_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';

const link = Object.assign({ key: '', send: false, recv: false }, store.get('ck.link', {}));
const saveLink = () => store.set('ck.link', link);

function newKey() {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, v => KEY_CHARS[v % KEY_CHARS.length]).join('');
}
const normKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const fmtKey = k => k.replace(/(.{4})(?=.)/g, '$1-');
const topic = () => 'ctecka-' + link.key;

// ---------- odesílání (telefon) ----------
let sendMsgTimer = null;
function sendToPc(code) {
  if (!link.send || !link.key) return;
  const note = txt => { $('linkInfo').textContent = txt; };
  fetch(LINK_HOST + topic(), { method: 'POST', body: code })
    .then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      log('odesláno na počítač:', code); note('Odesláno na počítač: ' + code);
      toast('Odesláno i na počítač');
    })
    .catch(e => { log('ODESLÁNÍ SELHALO:', e && e.message); note('Odeslání na počítač selhalo (' + (e && e.message) + ')'); toast('Na počítač se nepodařilo odeslat'); });
}

function renderSendUi() {
  $('linkKey').value = link.key ? fmtKey(link.key) : '';
  $('linkSend').checked = !!(link.send && link.key);
  $('linkInfo').textContent = link.send && link.key ? 'Každý zkopírovaný kód se pošle i na počítač.' : 'Vypnuto.';
  $('linkBadge').textContent = link.send && link.key ? ' · posílá na počítač' : '';
}
$('linkKey').oninput = () => {
  link.key = normKey($('linkKey').value); saveLink();
  if (link.key.length < 8) { link.send = false; }
  renderSendUi();
};
$('linkKey').onchange = () => { renderSendUi(); };
$('linkSend').onchange = () => {
  if ($('linkSend').checked && link.key.length < 8) { toast('Nejdřív opiš klíč z počítače'); $('linkSend').checked = false; return; }
  link.send = $('linkSend').checked; saveLink(); renderSendUi(); log('posílání na počítač:', link.send);
};

// ---------- příjem (počítač) ----------
let es = null, esTimer = null, lastMsgTime = 0, recvPending = null;
const seenIds = new Set();
let recvHistory = store.get('ck.recvHist', []);

function recvStatus(cls, big, code) { setStatus($('statusRecv'), cls, big, code); }

function connectRecv() {
  if (!link.key) return;
  closeRecv();
  const url = LINK_HOST + topic() + '/sse' + (lastMsgTime ? '?since=' + lastMsgTime : '');
  log('příjem: připojuji', url.replace(link.key, '***'));
  es = new EventSource(url);
  es.onopen = () => {
    log('příjem: připojeno');
    if (!recvPending && !recvHistory.length) recvStatus('info', 'Čekám na kód z telefonu', 'Na telefonu zadej klíč a naskenuj kód');
    $('recvConn').textContent = '● připojeno';
    $('recvConn').style.color = 'var(--ok)';
  };
  es.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (!m || m.event !== 'message' || !m.message) return;
    if (m.id && seenIds.has(m.id)) return;
    if (m.id) seenIds.add(m.id);
    if (m.time) lastMsgTime = m.time;
    onRecv(String(m.message).trim());
  };
  es.onerror = () => {
    $('recvConn').textContent = '● odpojeno, zkouším znovu';
    $('recvConn').style.color = 'var(--warn)';
    log('příjem: spojení spadlo, za 3 s znovu');
    closeRecv(); esTimer = setTimeout(connectRecv, 3000);
  };
}
function closeRecv() { if (es) { es.close(); es = null; } clearTimeout(esTimer); }

// Zápis do schránky s důvodem selhání (kvůli diagnostice).
function browserName() {
  const u = navigator.userAgent;
  return /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : 'jiný';
}
function tryCopy(text) {
  let p; try { p = navigator.clipboard.writeText(text); } catch (e) { p = Promise.reject(e); }
  return Promise.resolve(p).then(() => ({ ok: true }), err => {
    if (legacyCopy(text)) return { ok: true };
    const perm = (navigator.permissions && navigator.permissions.query)
      ? navigator.permissions.query({ name: 'clipboard-write' }).then(s => s.state, () => 'nelze zjistit') : Promise.resolve('nelze zjistit');
    return perm.then(state => ({ ok: false,
      why: (err && (err.name || err.message) || 'chyba') + ' · ' + browserName() + ' · fokus: ' + (document.hasFocus() ? 'ano' : 'ne') + ' · oprávnění schránky: ' + state +
        ' · aktivace: ' + (navigator.userActivation ? (navigator.userActivation.isActive ? 'ano' : 'ne') : '?') }));
  });
}

function onRecv(code) {
  if (!code) return;
  log('příjem: dorazil kód', code);
  recvHistory = [code].concat(recvHistory.filter(c => c !== code)).slice(0, 30);
  store.set('ck.recvHist', recvHistory); renderRecv();
  document.title = '● ' + code;
  sound('ok');
  recvPending = code;
  flushRecv(true);
}

// Zkusí zapsat čekající kód. Volá se při příchodu kódu, při návratu na kartu, při kliknutí a každou vteřinu dokola.
function flushRecv(first) {
  if (!recvPending || flushRecv.busy) return;
  const c = recvPending; flushRecv.busy = true;
  tryCopy(c).then(r => {
    flushRecv.busy = false;
    if (recvPending !== c) return;
    if (r.ok) { recvPending = null; document.title = 'Čtečka kódů'; recvStatus('ok', '✓ ZKOPÍROVÁNO', c); log('příjem: zkopírováno', c); return; }
    if (first || !flushRecv.failLogged) log('příjem: kopírování odmítnuto:', r.why);
    flushRecv.failLogged = true;
    recvStatus('dup', 'KLIKNI SEM → ZKOPÍRUJ', c + '  (prohlížeč odmítl: ' + r.why + ')');
  });
}
setInterval(() => { if (recvPending && !document.hidden) flushRecv(); }, 1000);
window.addEventListener('focus', () => { if (mode === 'recv') flushRecv(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && mode === 'recv') flushRecv(); });
document.addEventListener('pointerdown', () => { if (mode === 'recv') flushRecv(); });
document.addEventListener('keydown', () => { if (mode === 'recv') flushRecv(); });

function renderRecv() {
  $('recvKey').textContent = link.key ? fmtKey(link.key) : '';
  const ul = $('recvList'); ul.innerHTML = '';
  recvHistory.forEach(c => {
    const li = document.createElement('li');
    const s = document.createElement('span'); s.textContent = c; li.appendChild(s);
    const b = document.createElement('button'); b.textContent = '⧉';
    b.onclick = () => copyNow(c).then(ok => toast(ok ? 'Zkopírováno: ' + c : 'Klikni do stránky a zkus znovu'));
    li.appendChild(b); ul.appendChild(li);
  });
}

function startRecv() {
  if (!link.key) { link.key = newKey(); }
  link.recv = true; saveLink(); renderRecv(); connectRecv();
  if (!recvPending) recvStatus('info', 'Čekám na kód z telefonu', 'Na telefonu zadej klíč a naskenuj kód');
}
$('btnNewKey').onclick = () => {
  if (!confirm('Nový klíč: telefon bude potřeba spárovat znovu. Pokračovat?')) return;
  link.key = newKey(); lastMsgTime = 0; saveLink(); renderRecv(); connectRecv(); toast('Nový klíč');
};
$('btnClearRecv').onclick = () => { recvHistory = []; store.set('ck.recvHist', recvHistory); renderRecv(); };
$('btnCopyRecvKey').onclick = () => copyNow(location.origin + location.pathname + '#p=' + link.key).then(ok => toast(ok ? 'Odkaz zkopírován, pošli si ho na telefon' : 'Kopírování se nepovedlo'));
$('statusRecv').onclick = () => flushRecv();

// Příkazy pro okno na počítači, které nastavují schránku samy.
function scriptFor(os) {
  const u = LINK_HOST + topic() + '/';
  // Při startu se staré kódy jen označí jako vyřízené (bez porovnávání hodin počítače a serveru).
  if (os === 'win')
    return "try{ [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12 }catch{}; " +
      "try{ [Net.WebRequest]::DefaultWebProxy.Credentials=[Net.CredentialCache]::DefaultNetworkCredentials }catch{}; " +
      "$u='" + u + "text'; $seen=@{}; $first=$true; $ok=$null; Write-Host 'Spoustim, zkousim spojeni se serverem (nejvyse 10 s)...'; " +
      "while($true){ try{ $t=[string](Invoke-RestMethod ($u+'?c='+[guid]::NewGuid().ToString('N')) -TimeoutSec 10 -UseBasicParsing); " +
      "if($ok -ne $true){ $ok=$true; Write-Host 'Spojeni OK - cekam na kody z telefonu (zavrenim okna zastavis)' }; " +
      "foreach($line in $t.Split([char]10)){ $p=$line.Trim().Split([char]9,2); if(($p.Count -lt 2) -or (-not $p[0])){ continue }; " +
      "if($first){ $seen[$p[0]]=1 } elseif(-not $seen[$p[0]]){ $seen[$p[0]]=1; Set-Clipboard -Value $p[1]; Write-Host (Get-Date -f HH:mm:ss) $p[1] } }; $first=$false " +
      "}catch{ if($ok -ne $false){ $ok=$false; Write-Host 'CHYBA spojeni:' $_.Exception.Message } }; Start-Sleep -Milliseconds 800 }";
  return "u='" + u + "text'; f=/tmp/.ck_$$; curl -s \"$u\" | cut -f1 > $f; echo 'Cekam na kody z telefonu (Ctrl+C zastavi)'; " +
    "while true; do curl -s \"$u\" | while IFS=$'\\t' read -r id msg; do [ -z \"$id\" ] && continue; grep -qx \"$id\" $f || { echo \"$id\" >> $f; printf %s \"$msg\" | pbcopy; echo \"$(date +%T) $msg\"; }; done; sleep 1; done";
}
function showScript(os) {
  if (!link.key) return;
  copyNow(scriptFor(os)).then(ok => {
    $('scriptInfo').textContent = ok
      ? (os === 'win' ? 'Příkaz je ve schránce. Otevři PowerShell (Start → napiš „powershell“), vlož ho (Ctrl+V) a stiskni Enter. Okno nech otevřené.' : 'Příkaz je ve schránce. Otevři Terminál, vlož ho (Cmd+V) a stiskni Enter. Okno nech otevřené.')
      : 'Nepodařilo se zkopírovat. Klepni znovu.';
  });
}
$('btnScriptWin').onclick = () => showScript('win');
$('btnBat').onclick = () => {
  if (!link.key) return;
  const bat = '@echo off\r\nrem Cteka kodu: kody z telefonu se samy kopiruji do schranky. Zavrenim okna se zastavi.\r\n' +
    'start "Ctecka kodu" /min powershell -NoProfile -ExecutionPolicy Bypass -Command "' + scriptFor('win') + '"\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bat], { type: 'application/octet-stream' }));
  a.download = 'ctecka-schranka.bat'; document.body.appendChild(a); a.click(); a.remove();
  $('scriptInfo').textContent = 'Stažený soubor ctecka-schranka.bat dvakrát klikni. Otevře se minimalizované okno (na liště), které zůstane běžet. Když Windows hlásí „nerozpoznaná aplikace“, zvol Další informace → Přesto spustit. Zavřením okna se kopírování zastaví.';
  log('stažen .bat');
};
$('btnScriptMac').onclick = () => showScript('mac');

// Odkaz s klíčem v adrese (#p=klíč) spáruje telefon jedním otevřením.
(function applyHash() {
  const m = /[#&]p=([a-z0-9-]+)/i.exec(location.hash);
  if (!m) return;
  const k = normKey(m[1]);
  if (k.length >= 8) { link.key = k; link.send = true; saveLink(); history.replaceState(null, '', location.pathname); toast('Telefon spárován s počítačem'); }
})();

renderSendUi();
renderRecv();
if (link.recv && link.key) { showMode('recv'); }
