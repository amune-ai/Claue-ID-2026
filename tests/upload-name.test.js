// Server side of the smart upload: template key must fit the category, Civil ID must be the user's, and the
// server names the file "<Type>, <Name>, <DD-MM-YYYY>, <Code>.pdf" with the leave's own date.
// Usage: node tests/upload-name.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const ctx = vm.createContext({});
const D = vm.runInContext('Date', ctx);
const pad = n => String(n).padStart(2, '0');
const row = (vals, w = 24) => { const r = Array(w).fill(''); Object.keys(vals).forEach(k => { r[k] = vals[k]; }); return r; };
const tabs = {
  // SickLeave: C ID, E date, I code
  SickLeave: [row({}), row({ 2: '111', 4: new D(2026, 11, 5), 8: 'SL1' }), row({ 2: '222', 4: new D(2026, 11, 6), 8: 'SL2' })],
  // Vacation: C ID, E type, F from, G to, J code
  Vacation: [row({}), row({ 0: 't', 2: '111', 4: 'Vacation', 5: new D(2027, 0, 10), 6: new D(2027, 0, 14), 9: 'V1' }),
                      row({ 0: 't', 2: '111', 4: 'Vacation (عرضي)', 5: new D(2027, 1, 3), 6: new D(2027, 1, 3), 9: 'V2' }),
                      row({ 0: 't', 2: '111', 4: 'Vacation', 5: new D(2027, 2, 1), 6: new D(2027, 2, 9), 9: 'V3' })],
  // EqrarAwdah: C ID, I due date, J code (two notices for V1: the latest wins)
  EqrarAwdah: [row({}), row({ 2: '111', 8: new D(2027, 0, 15), 9: 'V1' }), row({ 2: '111', 8: new D(2027, 0, 16), 9: 'V1' })],
};
const finder = (name, col) => t => ({ matchEntireCell: () => ({ findAll: () =>
  tabs[name].map((x, i) => [x, i + 1]).filter(([x, r]) => r > 1 && String(x[col - 1]) === String(t)).map(([, r]) => ({ getRow: () => r })) }) });
const sheet = name => ({
  getLastRow: () => tabs[name].length, getLastColumn: () => 24,
  getRange: (r, c, n, w) => {
    if (r === 'J:J') return { createTextFinder: finder(name, 10) };
    if (n && w === 1 && r === 2) return { createTextFinder: finder(name, c) };
    return { getValues: () => tabs[name].slice(r - 1, r - 1 + (n || 1)).map(x => x.slice(c - 1, c - 1 + (w || 1))) };
  },
});
const created = [], logged = [];
Object.assign(ctx, {
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheet(n), getSpreadsheetTimeZone: () => 'Asia/Riyadh' }),
    openById: () => ({ getSheetByName: () => ({}) }) },
  Utilities: { base64Decode: () => [1], newBlob: (b, t, n) => ({ name: n }),
    formatDate: (d, tz, f) => pad(d.getDate()) + '-' + pad(d.getMonth() + 1) + '-' + d.getFullYear() },
  DriveApp: { getFolderById: () => ({ createFile: blob => { created.push(blob.name); return { setSharing: () => {}, getUrl: () => 'u' }; } }),
    Access: {}, Permission: {} },
  Logger: { log: () => {} }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
});
vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
const run = s => vm.runInContext(s, ctx);
run("assertValidPdfBytes = () => {}; upsertUploadRow = (sh, code, r) => { __rows.push(r); }; var __rows = [];");
run("getData = id => id === '111' ? Object.assign(Array(17).fill(''), {0: 'Ahmad Ali', 16: '283101800659'}) : undefined;");
const me = "'283101800659'";
// ID-2026: no session token; name and ID come from the page
const up = (fn, code, key, civil = me) => run(`${fn}('AAAA', 'whatever.pdf', 'Ahmad Ali', '111', 'summary', '${code}', '${key}', ${civil})`);

up('uploadSickLeavePdf', 'SL1', 'sickLeave1');
up('uploadSickLeavePdf', 'SL1', 'sickLeave2');
up('uploadVacationPdf', 'V1', 'vacation');
up('uploadVacationPdf', 'V2', 'vacationArda');            // عرضي vacation + عارضة form
up('uploadEqrarAwdahPdf', 'V1', 'eqrarAwdah');
up('uploadEqrarAwdahPdf', 'V3', 'eqrarAwdah');   // no notice yet -> the vacation's to-date
assert.deepStrictEqual(created, [
  'SickleaveSahel, Ahmad Ali, 05-12-2026, SL1.pdf',
  'Sickleave, Ahmad Ali, 05-12-2026, SL1.pdf',
  'Vacation, Ahmad Ali, 10-01-2027, V1.pdf',
  'عرضي, Ahmad Ali, 03-02-2027, V2.pdf',
  'إعلام عودة, Ahmad Ali, 16-01-2027, V1.pdf',
  'إعلام عودة, Ahmad Ali, 09-03-2027, V3.pdf',
]);
// refusals: nothing is created
const n = created.length;
assert.throws(() => up('uploadSickLeavePdf', 'SL1', 'vacation'), /UPLOAD_REFUSED/);           // wrong template for the category
assert.throws(() => up('uploadVacationPdf', 'V1', 'eqrarAwdah'), /UPLOAD_REFUSED/);
assert.throws(() => up('uploadEqrarAwdahPdf', 'V1', 'vacation'), /UPLOAD_REFUSED/);
assert.throws(() => up('uploadVacationPdf', 'V1', 'hacked'), /UPLOAD_REFUSED/);               // unknown key
assert.throws(() => up('uploadVacationPdf', 'V2', 'vacation'), /UPLOAD_REFUSED: .*عرضي/);       // strict: عرضي needs the عارضة form
assert.throws(() => up('uploadVacationPdf', 'V1', 'vacationArda'), /UPLOAD_REFUSED: .*not عرضي/); // strict: عارضة form only for عرضي
assert.throws(() => up('uploadSickLeavePdf', 'SL1', 'vacationArda'), /UPLOAD_REFUSED/);
assert.throws(() => up('uploadSickLeavePdf', 'SL1', 'sickLeave1', "'999999999999'"), /UPLOAD_REFUSED/); // not my Civil ID
assert.throws(() => up('uploadSickLeavePdf', 'SL1', 'sickLeave1', "''"), /UPLOAD_REFUSED/);
assert.strictEqual(created.length, n);
console.log('upload-name tests passed');
