// Vacation form: when the type is "Vacation (عرضي)" the "To" date = "From" date and is locked (2026-12-10).
// Runs the page's real syncArdaDates / ctDate / toggleReturnFields with a tiny fake DOM.
// Usage: node tests/arda-dates.test.js
const fs = require('fs'), assert = require('assert');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const fnSrc = name => { const a = html.indexOf('function ' + name + '('); assert.ok(a > -1, name + ' exists');
  let i = html.indexOf('{', a), depth = 0; for (; i < html.length; i++) { if (html[i] === '{') depth++; else if (html[i] === '}' && --depth === 0) break; }
  return html.slice(a, i + 1); };
const el = {};
['question3', 'from', 'to', 'numberOf3', 'confirmation3', 'btn3'].forEach(id => { el[id] = { value: '', disabled: false, checked: false }; });
const document = { getElementById: id => el[id], querySelectorAll: () => [] };
const Swal = { fire: () => {} }, NO_VIDEO = '', google = { script: { run: {} } };
const api = new Function('document', 'Swal', 'NO_VIDEO', 'google',
  fnSrc('syncArdaDates') + fnSrc('ctDate') + fnSrc('toggleReturnFields') + '; return { syncArdaDates, ctDate, toggleReturnFields };')(document, Swal, NO_VIDEO, google);

// choose عرضي, then pick a From date -> To follows, locked, 1 day
el.question3.value = 'Vacation (عرضي)'; api.toggleReturnFields();
assert.strictEqual(el.to.disabled, true, 'To is locked for عرضي');
el.from.value = '2026-12-15'; api.ctDate();
assert.strictEqual(el.to.value, '2026-12-15'); assert.strictEqual(String(el.numberOf3.value), '1');
el.from.value = '2026-12-20'; api.ctDate();                       // From changes -> To follows
assert.strictEqual(el.to.value, '2026-12-20'); assert.strictEqual(String(el.numberOf3.value), '1');
// switch to another type -> To unlocked, can differ
el.question3.value = 'Vacation'; api.toggleReturnFields();
assert.strictEqual(el.to.disabled, false, 'To unlocked for other types');
el.to.value = '2026-12-24'; api.ctDate();
assert.strictEqual(String(el.numberOf3.value), '5');
// back to عرضي: To snaps to From again
el.question3.value = 'Vacation (عرضي)'; api.toggleReturnFields();
assert.strictEqual(el.to.value, '2026-12-20'); assert.strictEqual(el.to.disabled, true);
// after a successful submit the type goes back to "Choose" and the form calls syncArdaDates -> unlocked
assert.match(fnSrc('confirmSubmit3'), /question3\.selectedIndex = 0;\s*\n\s*syncArdaDates\(\);/, 'reset after submit unlocks To');
console.log('arda-dates tests passed');
