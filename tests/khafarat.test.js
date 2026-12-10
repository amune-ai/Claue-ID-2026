// Home page Khafarat: only duties in the CURRENT month AND year are highlighted (dates are dd/mm/yyyy).
// Usage: node tests/khafarat.test.js
const fs = require('fs'), assert = require('assert');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const a = html.indexOf('function isCurrentMonth('); assert.ok(a > -1, 'isCurrentMonth exists');
let i = html.indexOf('{', a), depth = 0; for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
const isCurrentMonth = new Function(html.slice(a, i + 1) + '; return isCurrentMonth;')();
const now = new Date(2026, 11, 10); // 10 Dec 2026
assert.strictEqual(isCurrentMonth('15/12/2026 Riqqa Am', now), true);
assert.strictEqual(isCurrentMonth('5/12/2026 Riqqa Am', now), true);      // single-digit day
assert.strictEqual(isCurrentMonth('15/12/2025 Riqqa Am', now), false);    // same month, LAST year (the bug)
assert.strictEqual(isCurrentMonth('15/12/2027 Riqqa Am', now), false);    // same month, next year
assert.strictEqual(isCurrentMonth('01/11/2026 Adan Hospital PM', now), false);
assert.strictEqual(isCurrentMonth('01/01/2027 Fintas Am', now), false);
assert.strictEqual(isCurrentMonth('no date here', now), false);
assert.strictEqual(isCurrentMonth('', now), false);
// the Khafarat renderer uses it
assert.match(html, /if \(isCurrentMonth\(part, new Date\(\)\)\) \{/);
console.log('khafarat tests passed');
