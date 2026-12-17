// Malé předávací místo pro Čtečku kódů (stejné rozhraní jako ntfy):
//   POST /<kanál>      tělo = kód  → rozešle všem posluchačům
//   GET  /<kanál>/sse  proud událostí (?since=<unix čas> pošle i novější zprávy z paměti)
// Nic se neukládá na disk, v paměti zůstává posledních 20 zpráv na kanál po dobu 1 hodiny.
const http = require('http');
const PORT = +process.env.PORT || 8787;
const KEEP_MS = 3600e3, KEEP_N = 20, MAX_BODY = 200, MAX_CHANNELS = 500;
const chans = new Map(); // kanál -> { subs:Set, msgs:[] }
const hits = new Map();  // ip -> [časy]
let seq = 0;

const chan = k => { let c = chans.get(k); if (!c && chans.size < MAX_CHANNELS) { c = { subs: new Set(), msgs: [], last: Date.now() }; chans.set(k, c); } return c; };
const limited = ip => { const n = Date.now(), a = (hits.get(ip) || []).filter(t => n - t < 60e3); a.push(n); hits.set(ip, a); return a.length > 300; };
const sse = (res, ev, o) => res.write('event: ' + ev + '\ndata: ' + JSON.stringify(o) + '\n\n');

setInterval(() => {
  const n = Date.now();
  for (const [k, c] of chans) { c.msgs = c.msgs.filter(m => n - m.time * 1000 < KEEP_MS); if (!c.subs.size && !c.msgs.length && n - c.last > KEEP_MS) chans.delete(k); }
  for (const [ip, a] of hits) if (!a.some(t => n - t < 60e3)) hits.delete(ip);
}, 60e3).unref();

http.createServer((req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x');
  const parts = u.pathname.split('/').filter(Boolean);
  const key = parts[0] || '';
  if (!/^ctecka-[a-z0-9]{8,64}$/.test(key)) { res.writeHead(404); return res.end('ok'); }
  if (limited(ip)) { res.writeHead(429); return res.end('moc požadavků'); }

  if (req.method === 'POST' && parts.length === 1) {
    let b = ''; let big = false;
    req.on('data', d => { b += d; if (b.length > MAX_BODY) { big = true; req.destroy(); } });
    req.on('end', () => {
      if (big || !b.trim()) { res.writeHead(400); return res.end('chybné tělo'); }
      const c = chan(key); if (!c) { res.writeHead(503); return res.end('plno'); }
      const m = { id: Date.now().toString(36) + (++seq), time: Math.floor(Date.now() / 1000), event: 'message', topic: key, message: b.trim() };
      c.msgs.push(m); if (c.msgs.length > KEEP_N) c.msgs.shift(); c.last = Date.now();
      c.subs.forEach(r => sse(r, 'message', m));
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(m));
    });
    return;
  }
  if (req.method === 'GET' && (parts[1] === 'json' || parts[1] === 'text')) {
    // pro jednoduché skripty na počítači: zprávy od času ?since= (výchozí vše v paměti)
    const c = chans.get(key), since = +u.searchParams.get('since') || 0;
    const ms = c ? c.msgs.filter(m => m.time >= since) : [];
    if (parts[1] === 'json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(ms)); }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(ms.map(m => m.id + '\t' + m.message.replace(/[\t\r\n]/g, ' ')).join('\n') + (ms.length ? '\n' : ''));
  }
  if (req.method === 'GET' && parts[1] === 'sse') {
    const c = chan(key); if (!c) { res.writeHead(503); return res.end('plno'); }
    if (c.subs.size >= 10) { res.writeHead(429); return res.end('moc posluchačů'); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    sse(res, 'open', { id: 'open', time: Math.floor(Date.now() / 1000), event: 'open', topic: key });
    const since = +u.searchParams.get('since') || 0;
    if (since) c.msgs.filter(m => m.time >= since).forEach(m => sse(res, 'message', m));
    c.subs.add(res);
    const ka = setInterval(() => sse(res, 'keepalive', { event: 'keepalive', time: Math.floor(Date.now() / 1000) }), 30e3);
    req.on('close', () => { clearInterval(ka); c.subs.delete(res); });
    return;
  }
  res.writeHead(404); res.end('ok');
}).listen(PORT, '127.0.0.1', () => console.log('relay běží na 127.0.0.1:' + PORT));
