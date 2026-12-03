// deleteTestSubmits_: deletes exactly the confirmed rows (tab + timestamp + ID), their Cancellation copies,
// trashes their PDFs; stops without changes if any confirmed row is missing or ambiguous.
// Usage: node tests/cleanup.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');

function world(extra = {}) {
  const ctx = vm.createContext({});
  const D = vm.runInContext('Date', ctx);
  const at = s => new D('2026-12-03T' + s + '+03:00');
  const disp = v => v instanceof D ? '03/12/2026 ' + v.toISOString().slice(11, 19).replace(/^(\d\d)/, h => String((+h + 3) % 24).padStart(2, '0')) : String(v ?? '');
  const row = (vals, w = 56) => { const r = Array(w).fill(''); vals.forEach((v, i) => { if (v !== undefined) r[i] = v; }); return r; };
  const tabs = {
    Permission: [row(['h']), row([at('00:30:00'), 'Real', '111']), row([at('03:09:03'), 'Me', '95507', 'X', 'd', 'Am', 'Start'])],
    SickLeave: [row(['h'])],
    Vacation: [row(['h']), row([at('03:28:56'), 'Me', '95507', 'X', 'Vacation', 'a', 'b', '6', 'No'], 56)],
    EqrarAwdah: [row(['h'])],
    WeekendDutyChange: [row(['h']), row([at('04:06:43'), 'Me', '95507', 'Adan Hospital PM', 'd1', 'Colleague', 'Adan Hospital AM', 'd2'])],
    'Cancellation Permission': [row(['key'])], 'Cancellation SickLeave': [row(['key'])], CancellationVacation: [row(['key'])],
  };
  tabs.Vacation[1][55] = 'https://drive.google.com/file/d/PDFVAC123456789/view';
  if (extra.cancelPerm) { tabs.Permission[2][15] = 'Submitted'; tabs['Cancellation Permission'].push(row(['03/12/2026 03:09:03'])); }
  if (extra.dupPerm) tabs.Permission.push(row([at('03:09:03'), 'Me', '95507']));
  const trashed = [], deleted = [];
  const sheet = name => ({
    getLastRow: () => tabs[name].length,
    getRange: (r, c, n, w) => typeof r === 'string'
      ? { getDisplayValues: () => tabs[name].map(x => [name.startsWith('Cancellation') ? x[0] : disp(x[0])]) }
      : { getValues: () => tabs[name].slice(r - 1, r - 1 + n).map(x => x.slice(c - 1, c - 1 + w)),
          getDisplayValues: () => tabs[name].slice(r - 1, r - 1 + n).map(x => x.slice(c - 1, c - 1 + w).map(disp)) },
    deleteRow: r => { deleted.push(name + ' ' + r); tabs[name].splice(r - 1, 1); },
  });
  Object.assign(ctx, {
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => tabs[n] ? sheet(n) : null, getOwner: () => ({ getEmail: () => 'o' }), getEditors: () => [] }), flush: () => {} },
    DriveApp: { getFileById: id => ({ setTrashed: v => { trashed.push(id); } }) },
    Session: { getActiveUser: () => ({ getEmail: () => 'o' }) }, ScriptApp: { getProjectTriggers: () => [] },
    Logger: { log: () => {} }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  });
  vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
  const CONF = "[['Permission','03/12/2026 03:09:03','95507'],['Vacation','03/12/2026 03:28:56','95507'],['WeekendDutyChange','03/12/2026 04:06:43','95507']]";
  return { tabs, trashed, deleted, run: (c = CONF) => vm.runInContext('deleteTestSubmits_(' + c + ')', ctx) };
}

{ const w = world();
  const out = w.run();
  assert.match(out, /DELETED 3 test rows/, out);
  assert.deepStrictEqual(w.deleted.sort(), ['Permission 3', 'Vacation 2', 'WeekendDutyChange 2']);
  assert.deepStrictEqual(w.trashed, ['PDFVAC123456789']);
  assert.strictEqual(w.tabs.Permission.length, 2);           // the real 00:30 row stays
  assert.match(out, /0 of them remain/); }
{ const w = world({ cancelPerm: true });                      // a cancelled test: its Cancellation copy goes too
  const out = w.run();
  assert.match(out, /DELETED/);
  assert.ok(w.deleted.includes('Cancellation Permission 2'), JSON.stringify(w.deleted)); }
{ const w = world();                                          // a confirmed row that isn't there -> nothing changed
  const out = w.run("[['Permission','03/12/2026 03:09:59','95507']]");
  assert.match(out, /STOPPED/); assert.deepStrictEqual(w.deleted, []); assert.deepStrictEqual(w.trashed, []); }
{ const w = world({ dupPerm: true });                         // ambiguous (two rows, same time + ID) -> nothing changed
  const out = w.run();
  assert.match(out, /STOPPED/); assert.deepStrictEqual(w.deleted, []); }
{ const w = world();                                          // another person's row is never matched
  const out = w.run("[['Permission','03/12/2026 03:09:03','111']]");
  assert.match(out, /STOPPED/); assert.deepStrictEqual(w.deleted, []); }
console.log('cleanup tests passed');
