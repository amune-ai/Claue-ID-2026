// Duplicate guard: an identical request from the same person (not cancelled) is not saved again.
// Usage: node tests/duplicates.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const ctx = vm.createContext({});
const D = vm.runInContext('Date', ctx); // dates from the script's own context, like Sheets returns them
// Sheets stores typed dates as real dates and numbers as numbers: the guard must still see them as equal.
const day = (y, m, d) => new D(y, m - 1, d);
const pad = n => String(n).padStart(2, '0');

const tabs = {
  // Permission: A time, B name, C ID, D center, E date, F shift, G period, ... J status, ... P cancel flag
  Permission: [Array(16).fill('h')],
  SickLeave: [Array(16).fill('h')],
  Vacation: [Array(21).fill('h')],
  WeekendDutyChange: [Array(11).fill('h')],
};
const row = (w, vals, extra = {}) => { const r = Array(w).fill(''); vals.forEach((v, i) => { r[i] = v; }); Object.keys(extra).forEach(k => { r[k] = extra[k]; }); return r; };
tabs.Permission.push(row(16, [day(2026, 11, 1), 'Dr A', '111', 'Riqqa', day(2026, 12, 5), 'Am', 'Start'], { 9: 'Not Approved' }));
tabs.Permission.push(row(16, [day(2026, 11, 1), 'Dr A', '111', 'Riqqa', day(2026, 12, 9), 'Pm', 'End'], { 15: 'Submitted' })); // cancelled
tabs.SickLeave.push(row(16, [day(2026, 11, 1), 'Dr A', '111', 'Riqqa', day(2026, 12, 1), 'Sick Leave', 2, 'No']));
tabs.Vacation.push(row(21, [day(2026, 11, 1), 'Dr A', '111', 'Riqqa', 'Vacation', day(2027, 1, 10), day(2027, 1, 14), 5, 'No']));
tabs.WeekendDutyChange.push(row(11, [day(2026, 11, 1), 'Dr A', '111', 'Riqqa Am', day(2027, 1, 16), 'Dr B', 'Fintas Am', day(2027, 1, 17)]));

let mails = 0, locks = 0, unlocks = 0;
const sheet = name => {
  const rows = tabs[name];
  return {
    getLastRow: () => rows.length,
    getRange: (r, c, n, w) => typeof r === 'string'
      ? { getValues: () => rows.map(x => [x[0]]) } // "A:A"
      : { getValues: () => rows.slice(r - 1, r - 1 + n).map(x => { const o = x.slice(c - 1, c - 1 + w); while (o.length < w) o.push(''); return o; }),
          setValues: v => { rows[r - 1] = v[0].concat(Array(21).fill('')).slice(0, 21); } },
    appendRow: r => rows.push(r),
  };
};
Object.assign(ctx, {
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => tabs[n] ? sheet(n) : { getRange: () => ({ getValues: () => [[]], setValue: () => {} }), getLastRow: () => 1 }, getSpreadsheetTimeZone: () => 'Asia/Riyadh' }), flush: () => {} },
  Utilities: { formatDate: (d, tz, f) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) },
  LockService: { getScriptLock: () => ({ waitLock: () => { locks++; }, releaseLock: () => { unlocks++; } }) },
    MailApp: { sendEmail: () => { mails++; }, getRemainingDailyQuota: () => 1 },
  Logger: { log: () => {} }, console: { log: () => {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
});
vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
vm.runInContext("getEmailSettings = () => ({ targetEmail: 'x', subjectEmail: 'y', senderName: 'z' })", ctx);
const run = s => vm.runInContext(s, ctx);
const count = t => tabs[t].length - 1;

// Permission: identical to a REJECTED one -> blocked (user's choice: only cancelled requests may be sent again)
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-05', shift: 'Am', period: 'Start'})"), 'DUPLICATE');
assert.strictEqual(count('Permission'), 2); assert.strictEqual(mails, 0);
// identical to a CANCELLED one -> saved
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-09', shift: 'Pm', period: 'End'})"), true);
assert.strictEqual(count('Permission'), 3); assert.strictEqual(mails, 1);
// sending that new one again -> blocked
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-09', shift: 'Pm', period: 'End'})"), 'DUPLICATE');
// a different request (other date / other shift) -> saved; case and spaces don't make it "different"
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-06', shift: 'Am', period: 'Start'})"), true);
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: ' riqqa ', date: '2026-12-06', shift: 'AM', period: 'start'})"), 'DUPLICATE');
assert.strictEqual(count('Permission'), 4);

// SickLeave: number stored as 2, sent as "2" / "02" -> same request
assert.strictEqual(run("saveData2({name2: 'Dr A', id2: '111', centers2: 'Riqqa', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '02', question2b: 'No'})"), 'DUPLICATE');
assert.strictEqual(run("saveData2({name2: 'Dr A', id2: '111', centers2: 'Riqqa', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '3', question2b: 'No'})"), true);
assert.strictEqual(count('SickLeave'), 2);

// Vacation: duplicate stops before any write or PDF work
assert.strictEqual(run("saveData3({name3: 'Dr A', id3: '111', centers3: 'Riqqa', question3: 'Vacation', fromDate: '2027-01-10', to: '2027-01-14', numberOf3: '5', question3b: 'No'})"), 'DUPLICATE');
assert.strictEqual(count('Vacation'), 1);
// a new Vacation request is written on the next row (the PDF step may fail here: no Drive in tests)
try { run("saveData3({name3: 'Dr A', id3: '111', centers3: 'Riqqa', question3: 'Vacation', fromDate: '2027-02-01', to: '2027-02-03', numberOf3: '3', question3b: 'No'})"); } catch (e) {}
assert.strictEqual(count('Vacation'), 2);
assert.deepStrictEqual([...tabs.Vacation[2].slice(1, 9)], ['Dr A', '111', 'Riqqa', 'Vacation', '2027-02-01', '2027-02-03', '3', 'No']);

// Weekend Duty Change (old form: center + date pickers): same swap again -> blocked
assert.strictEqual(run("saveData5({name5: 'Dr A', id5: '111', centers5: 'Riqqa Am', date5: '2027-01-16', nameOfColleague5: 'Dr B', otherColleague: 'Fintas Am', date5b: '2027-01-17'})"), 'DUPLICATE');
assert.strictEqual(run("saveData5({name5: 'Dr A', id5: '111', centers5: 'Riqqa Am', date5: '2027-01-23', nameOfColleague5: 'Dr B', otherColleague: 'Fintas Am', date5b: '2027-01-17'})"), true);
assert.strictEqual(count('WeekendDutyChange'), 2);

// another person's identical request is NOT a duplicate of Dr A's
tabs.Permission.push(row(16, [day(2026, 11, 2), 'Dr Z', '999', 'Riqqa', day(2026, 12, 20), 'Am', 'Start']));
assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-20', shift: 'Am', period: 'Start'})"), true);

// every check+write ran under the script lock, and the lock was always released
assert.ok(locks > 0); assert.strictEqual(locks, unlocks);
console.log('duplicates tests passed');
