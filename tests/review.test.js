// Duplicate review list: read-only on the main sheet, writes only to a NEW spreadsheet.
// Usage: node tests/review.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const ctx = vm.createContext({});
const D = vm.runInContext('Date', ctx);
const pad = n => String(n).padStart(2, '0');
const t = (min) => new D(2026, 10, 1, 8, min);
const W = 21;
const row = (vals, extra = {}) => { const r = Array(W).fill(''); vals.forEach((v, i) => { r[i] = v; }); Object.keys(extra).forEach(k => { r[k] = extra[k]; }); return r; };

const tabs = {
  // Permission: C ID, D center, E date, F shift, G period, J (10) status, P (16) cancel flag
  Permission: [Array(W).fill('h'),
    row([t(0), 'Dr A', '111', 'Riqqa', new D(2026, 11, 5), 'Am', 'Start']),                                  // row 2
    row([t(3), 'Dr A', '111', 'Riqqa', new D(2026, 11, 5), 'Am', 'Start'], { 9: 'Approved by Admin' }),      // row 3: copy, but approved -> KEEP
    row([t(9), 'Dr A', '111', 'Riqqa', new D(2026, 11, 5), 'Am', 'Start']),                                  // row 4: copy
    row([t(20), 'Dr B', '222', 'Riqqa', new D(2026, 11, 5), 'Am', 'Start']),                                 // row 5: other person
    row([t(30), 'Dr C', '333', 'Adan', new D(2026, 11, 7), 'Pm', 'End'], { 15: 'Submitted' }),               // row 6: cancelled
    row([t(31), 'Dr C', '333', 'Adan', new D(2026, 11, 7), 'Pm', 'End']),                                    // row 7: re-sent after cancel = fine
    row([t(40), 'Dr D', '444', 'Adan', new D(2026, 11, 8), 'Am', 'Start']),                                  // row 8
    row([t(41), 'Dr D', '444', 'Adan', new D(2026, 11, 8), 'Am', 'Start'])],                                 // row 9: copy, none approved -> keep earliest
  SickLeave: [Array(W).fill('h')], Vacation: [Array(W).fill('h')], WeekendDutyChange: [Array(W).fill('h')],
};
let writesToMain = 0, created = null, admin = true;
const sheet = name => {
  const rows = tabs[name];
  const get = (r, c, n, w) => rows.slice(r - 1, r - 1 + n).map(x => x.slice(c - 1, c - 1 + w));
  return { getLastRow: () => rows.length,
    getRange: (r, c, n, w) => ({ getValues: () => get(r, c, n, w),
      getDisplayValues: () => get(r, c, n, w).map(x => x.map(v => v instanceof D ? pad(v.getDate()) + '/' + pad(v.getMonth() + 1) + '/' + v.getFullYear() : String(v))),
      setValues: () => { writesToMain++; }, setValue: () => { writesToMain++; } }),
    appendRow: () => { writesToMain++; }, deleteRow: () => { writesToMain++; } };
};
const newBook = () => {
  const sheets = {};
  const mk = n => { const o = { rows: null, setName: () => o, setFrozenRows: () => {}, autoResizeColumns: () => {},
    getRange: () => ({ setValues: v => { o.rows = v; } }) }; sheets[n] = o; return o; };
  mk('Sheet1');
  return { sheets, getSheets: () => [sheets.Sheet1], insertSheet: n => mk(n), getUrl: () => 'https://docs.google.com/new-review' };
};
Object.assign(ctx, {
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => tabs[n] ? sheet(n) : null, getSpreadsheetTimeZone: () => 'Asia/Riyadh',
      getOwner: () => ({ getEmail: () => 'owner@x' }), getEditors: () => [] }),
    create: name => { created = newBook(); created.name = name; return created; }, flush: () => {} },
  Session: { getActiveUser: () => ({ getEmail: () => admin ? 'owner@x' : '' }) },
  ScriptApp: { getProjectTriggers: () => [] },
  Utilities: { formatDate: (d, tz, f) => f === 'yyyy-MM-dd' ? d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) : 'stamp' },
  Logger: { log: () => {} }, console: { log: () => {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
});
vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
const run = s => vm.runInContext(s, ctx);

// only an admin (spreadsheet owner/editor) may run it; same for the old report
admin = false;
assert.throws(() => run('buildDuplicateReviewList()'), /Not authorized/);
assert.throws(() => run('diagnoseDuplicates()'), /Not authorized/);
assert.strictEqual(created, null);
admin = true;

const url = run('buildDuplicateReviewList()');
assert.strictEqual(url, 'https://docs.google.com/new-review');
assert.strictEqual(writesToMain, 0); // the main sheet is never written
const review = Object.values(created.sheets).find(s => s.rows && s.rows[0][0] === 'Group');
const body = review.rows.slice(1);
const pick = (r) => body.filter(x => x[2] === r)[0];
// group 1: rows 2,3,4 -> keep row 3 (has an approval status), rows 2 and 4 = DELETE?
assert.strictEqual(pick(3)[3], 'KEEP');
assert.strictEqual(pick(2)[3], 'DELETE?');
assert.strictEqual(pick(4)[3], 'DELETE?');
assert.strictEqual(pick(2)[0], pick(4)[0]); // same group number
// group 2: rows 8,9 -> keep the earliest (none approved)
assert.strictEqual(pick(8)[3], 'KEEP');
assert.strictEqual(pick(9)[3], 'DELETE?');
// not listed: another person's identical request, a cancelled row, and the re-send after a cancel
[5, 6, 7].forEach(r => assert.strictEqual(pick(r), undefined));
assert.strictEqual(body.length, 5);
// summary: Permission 2 groups, 3 rows to delete
const summary = Object.values(created.sheets).find(s => s.rows && s.rows[0][0] === 'Tab');
assert.deepStrictEqual([...summary.rows.find(r => r[0] === 'Permission').slice(1, 3)], [2, 3]);
console.log('review tests passed');
