// Čistá logika bez DOMu (testovatelná v Node).

// Zjednodušení kódu pro porovnání: velká písmena, bez mezer a pomlček.
function normCode(s) {
  return String(s == null ? '' : s).toUpperCase().replace(/[\s\-_]/g, '');
}

// Z vloženého textu vytáhne kódy (IMEI / SN). Bere tokeny oddělené mezerou, tabulátorem,
// čárkou, středníkem nebo novým řádkem. Kód = jen písmena a číslice, aspoň 6 znaků,
// aspoň jedna číslice (vyřadí slova, data jako 12.3.2026 a krátká čísla).
function parseList(text) {
  const out = [];
  const seen = new Set();
  String(text || '').split(/[\s,;|]+/).forEach(tok => {
    const t = normCode(tok.replace(/^["'(\[]+|["')\]]+$/g, ''));
    if (t.length >= 6 && /^[A-Z0-9]+$/.test(t) && /[0-9]/.test(t) && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  });
  return out;
}

// Výsledek skenu proti seznamu: 'ok' | 'dup' | 'no'
function checkScan(code, listSet, foundSet) {
  const c = normCode(code);
  if (!listSet.has(c)) return { status: 'no', code: c };
  if (foundSet.has(c)) return { status: 'dup', code: c };
  return { status: 'ok', code: c };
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
  return new Set(list.map(c => c.length));
}

if (typeof module !== 'undefined') {
  module.exports = { normCode, parseList, checkScan, luhnOk, isImei, polyCenter, polyBox, pickNearest, hitTest, listLengths };
}
