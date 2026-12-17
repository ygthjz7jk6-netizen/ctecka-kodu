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

if (typeof module !== 'undefined') module.exports = { normCode, parseList, checkScan };
