// classifyPdf / decideUpload (index.html, between // <upload-decide> markers): which template, does it fit the
// chosen upload category, is it the user's own Civil ID. The parsers are faked here (they have their own test).
// Usage: node tests/upload-decide.test.js
const fs = require('fs'), assert = require('assert');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const block = html.slice(html.indexOf('// <upload-decide>'), html.indexOf('// </upload-decide>'));
const sick = { civilId: '283101800659', treatmentNo: '35962529', from: '2026-12-01', to: '2026-12-03', days: '1' };
const fakeSick = (items, qrY) => items === 'sick' ? sick : null;
const fakeForm = items => items === 'vac' ? { docType: 'vacation', civilId: '283101800659' }
                         : items === 'ret' ? { docType: 'eqrarAwdah', civilId: '283101800659' } : null;
const { classifyPdf, decideUpload } = new Function('parseSickLeave', 'parseLeaveForm', block + '; return { classifyPdf, decideUpload };')(fakeSick, fakeForm);

// classify: same rules as the QR project
assert.deepStrictEqual(classifyPdf({ items: 'sick', qr: 'CP35962529', qrY: 300, ocr: false }), { key: 'sickLeave1', civilId: '283101800659' });
assert.deepStrictEqual(classifyPdf({ items: 'sick', qr: 'CP35962529', qrY: 300, ocr: true }), { key: 'sickLeave2', civilId: '283101800659' });
assert.deepStrictEqual(classifyPdf({ items: 'sick', qr: 'CP99999999', qrY: 300 }), { error: 'qr' });       // QR ≠ treatment no.
assert.deepStrictEqual(classifyPdf({ items: 'vac', qr: '' }), { key: 'vacation', civilId: '283101800659' });
assert.deepStrictEqual(classifyPdf({ items: 'ret', qr: '' }), { key: 'eqrarAwdah', civilId: '283101800659' });
assert.deepStrictEqual(classifyPdf({ items: 'other', qr: '' }), { error: 'unknown' });
assert.deepStrictEqual(classifyPdf({ items: 'vac', qr: 'SOMETHING' }), { error: 'unknown' });          // a QR that isn't CP

// decide: category ↔ template, Civil ID
const me = '283101800659';
const ok = (cat, key) => decideUpload(cat, { key, civilId: me }, me);
assert.deepStrictEqual(ok('sick', 'sickLeave1'), { ok: true, key: 'sickLeave1', civilId: me });
assert.strictEqual(ok('sick', 'sickLeave2').ok, true);
assert.strictEqual(ok('vacation', 'vacation').ok, true);
assert.strictEqual(ok('eqrarawdah', 'eqrarAwdah').ok, true);
assert.strictEqual(ok('vacation', 'vacationArda').ok, true);                         // template 5 (عارضة) is a Vacation upload
assert.match(ok('sick', 'vacationArda').message, /عرضي \(عارضة\) form, but you chose Sick Leave/);
assert.match(ok('eqrarawdah', 'vacationArda').message, /but you chose اقرار عودة/);
const no = ok('sick', 'vacation');
assert.strictEqual(no.ok, false); assert.match(no.message, /Vacation form, but you chose Sick Leave/);
assert.match(ok('vacation', 'eqrarAwdah').message, /إعلام عودة form, but you chose Vacation/);
assert.match(ok('eqrarawdah', 'sickLeave1').message, /Sick Leave form, but you chose اقرار عودة/);
const other = decideUpload('sick', { key: 'sickLeave1', civilId: '111111111111' }, me);
assert.strictEqual(other.ok, false); assert.match(other.message, /111111111111/);
assert.match(decideUpload('sick', { key: 'sickLeave1', civilId: me }, '').message, /Contact the Admin/);  // no profile Civil ID
assert.match(decideUpload('vacation', { error: 'unknown' }, me).message, /not a recognised Vacation form/);
assert.match(decideUpload('sick', { error: 'qr' }, me).message, /QR code/);

// the page passes the template key + Civil ID to all 3 upload calls
for (const fn of ['uploadSickLeavePdf', 'uploadVacationPdf', 'uploadEqrarAwdahPdf']) {
  assert.match(html, new RegExp('\\.' + fn + '\\(base64, [^;]*, check\\.key, check\\.civilId\\)'), fn + ' passes key + civilId');
}
console.log('upload-decide tests passed');
