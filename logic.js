// Čistá logika bez DOMu (testovatelná v Node).

// Zjednodušení kódu pro porovnání: velká písmena, bez mezer a pomlček.
function normCode(s) {
  return String(s == null ? '' : s).toUpperCase().replace(/[\s\-_\/.]/g, '');
}

// Klíč pro porovnání se seznamem: čistě číselné kódy (IMEI) bez nul na začátku,
// takže „0123…“ a „123…“ jsou tentýž kód (Excel nuly na začátku často ořízne).
function matchKey(s) {
  const n = normCode(s);
  return /^\d+$/.test(n) ? (n.replace(/^0+/, '') || '0') : n;
}

// Z vloženého textu vytáhne kódy (IMEI / SN). Bere tokeny oddělené mezerou, tabulátorem,
// čárkou, středníkem nebo novým řádkem. Kód = písmena a číslice (u SN smí být uvnitř / . -),
// aspoň 6 znaků, aspoň jedna číslice (vyřadí slova, data jako 12.3.2026 a krátká čísla).
function parseList(text) {
  const out = [];
  const seen = new Set();
  String(text || '').split(/[\s,;|]+/).forEach(tok => {
    const raw = tok.replace(/^["'(\[]+|["')\]]+$/g, '');
    const t = normCode(raw);
    // oddělovače / a . jen u kódů s písmenem (SN jako 71170/V6ST00084), ne u dat a cen
    const sepOk = !/[\/.]/.test(raw) || /[A-Za-z]/.test(raw);
    if (t.length >= 6 && /^[A-Z0-9]+$/.test(t) && /[0-9]/.test(t) && sepOk && !seen.has(matchKey(t))) {
      seen.add(matchKey(t));
      out.push(raw.toUpperCase()); // původní tvar (i s nulami a lomítky) se hodí při kopírování chybějících
    }
  });
  return out;
}

// Výsledek skenu proti seznamu: 'ok' | 'dup' | 'no'. Množiny obsahují klíče (matchKey), code je tvar k zobrazení.
function checkScan(code, listSet, foundSet) {
  const c = normCode(code), k = matchKey(code);
  if (!listSet.has(k)) return { status: 'no', code: c, key: k };
  if (foundSet.has(k)) return { status: 'dup', code: c, key: k };
  return { status: 'ok', code: c, key: k };
}

// Luhnův součet (IMEI ho vždy splňuje).
function luhnOk(s) {
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    let d = s.charCodeAt(s.length - 1 - i) - 48;
    if (d < 0 || d > 9) return false;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

// IMEI = 15 číslic s platným Luhnovým součtem.
function isImei(s) {
  return /^\d{15}$/.test(s) && luhnOk(s);
}

// poly = [{x,y}, ...] (4 rohy). Střed a obálka.
function polyCenter(poly) {
  let x = 0, y = 0;
  poly.forEach(p => { x += p.x; y += p.y; });
  return { x: x / poly.length, y: y / poly.length };
}
function polyBox(poly) {
  const xs = poly.map(p => p.x), ys = poly.map(p => p.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

// Z položek {poly,...} vybere tu, jejíž střed je nejblíž bodu (cx, cy).
function pickNearest(items, cx, cy) {
  let best = null, bd = Infinity;
  items.forEach(it => {
    const c = polyCenter(it.poly);
    const d = (c.x - cx) * (c.x - cx) + (c.y - cy) * (c.y - cy);
    if (d < bd) { bd = d; best = it; }
  });
  return best;
}

// Klepnutí na bod (x, y): najde kód, jehož obálka (s rezervou pad) bod obsahuje; při více zásazích ten nejbližší.
function hitTest(items, x, y, pad) {
  const hits = items.filter(it => {
    const b = polyBox(it.poly);
    return x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad;
  });
  return hits.length ? pickNearest(hits, x, y) : null;
}

// Délky kódů v seznamu – kódy jiné délky (EAN, SN…) se při kontrole neřeší jako „není v seznamu“.
function listLengths(list) {
  return new Set(list.map(c => matchKey(c).length));
}

// Vypadá kód jako sériové číslo? Čárový kód Code128/Code39, 6–24 znaků (písmena, číslice, / . -).
// EAN, QR, DataMatrix a dlouhé EID (32 číslic) to nejsou. IMEI se řeší zvlášť.
function isSnLike(it) {
  if (it.format !== 'Code128' && it.format !== 'Code39') return false;
  if (it.imei) return false;
  return /^[A-Za-z0-9\/.\-]{6,24}$/.test(it.raw);
}

// Role kódů v záběru: 'imei1' | 'imei2' | 'sn' | 'other'.
// IMEI na jednom štítku (blízko sebe) tvoří skupinu. Nejvýš položený je IMEI1, ostatní IMEI2.
// Štítky na různých krabicích jsou daleko od sebe, takže každá má svoje IMEI1.
function assignRoles(items) {
  const imeis = items.filter(i => i.imei);
  const info = imeis.map(i => {
    const b = polyBox(i.poly), c = polyCenter(i.poly);
    return { it: i, cx: c.x, cy: c.y, w: b.x1 - b.x0, h: Math.max(b.y1 - b.y0, 1) };
  });
  const group = info.map((_, i) => i);
  const find = i => (group[i] === i ? i : (group[i] = find(group[i])));
  for (let a = 0; a < info.length; a++) {
    for (let b = a + 1; b < info.length; b++) {
      const dx = Math.abs(info[a].cx - info[b].cx), dy = Math.abs(info[a].cy - info[b].cy);
      const w = Math.max(info[a].w, info[b].w), h = Math.max(info[a].h, info[b].h);
      if (dx < 0.6 * w && dy < 8 * h) group[find(a)] = find(b);
    }
  }
  const top = new Map();
  info.forEach((o, i) => {
    const g = find(i);
    if (!top.has(g) || o.cy < info[top.get(g)].cy) top.set(g, i);
  });
  info.forEach((o, i) => { o.it.role = top.get(find(i)) === i ? 'imei1' : 'imei2'; });
  items.forEach(i => { if (!i.imei) i.role = isSnLike(i) ? 'sn' : 'other'; });
  return items;
}

if (typeof module !== 'undefined') {
  module.exports = { normCode, matchKey, parseList, checkScan, luhnOk, isImei, polyCenter, polyBox, pickNearest, hitTest, listLengths, isSnLike, assignRoles };
}
