// No request may be saved with an empty ID (col C) or Center (col D): the server fills an empty center from the
// person's profile; if still empty it refuses with MISSING_FIELDS and writes nothing. The page shows a message.
// Usage: node tests/missing.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');

function world(profileCenter) {
  const ctx = vm.createContext({});
  const tabs = {};
  ['Permission', 'SickLeave', 'Vacation', 'WeekendDutyChange', 'EqrarAwdah'].forEach(n => { tabs[n] = [Array(24).fill('h')]; });
  const vac = Object.assign(Array(24).fill(''), { 0: 'ts', 1: 'Dr A', 2: '111', 3: '', 9: 'C-7' }); // vacation row with EMPTY center
  tabs.Vacation.push(vac);
  const sheet = name => ({
    getLastRow: () => tabs[name].length, getLastColumn: () => 24,
    getRange: (r, c, n, w) => {
      if (r === 'J:J') return { createTextFinder: t => ({ matchEntireCell: () => ({ findAll: () =>
        tabs[name].map((x, i) => [x, i + 1]).filter(([x]) => x[9] === t).map(([, row]) => ({ getRow: () => row })) }) }) };
      if (typeof r === 'string') return { getValues: () => tabs[name].map(x => [x[0]]) };
      return { getValues: () => tabs[name].slice(r - 1, r - 1 + n).map(x => { const o = x.slice(c - 1, c - 1 + w); while (o.length < w) o.push(''); return o; }),
               setValues: v => { tabs[name][r - 1] = v[0]; }, setValue: () => {} };
    },
    appendRow: row => tabs[name].push(row),
  });
  Object.assign(ctx, {
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => tabs[n] ? sheet(n) : { getRange: () => ({ getValues: () => [[]], setValue: () => {} }), getLastRow: () => 1 }, getSpreadsheetTimeZone: () => 'Asia/Riyadh' }), flush: () => {} },
    Utilities: { formatDate: d => String(d) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    MailApp: { sendEmail: () => {}, getRemainingDailyQuota: () => 1 },
    DriveApp: { getFolderById: () => { throw new Error('no Drive in tests'); } },
    Logger: { log: () => {} }, console: { log: () => {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  });
  vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
  const run = s => vm.runInContext(s, ctx);
  run("getEmailSettings = () => ({ targetEmail: 'x', subjectEmail: 'y', senderName: 'z' })");
  run(`getData = id => id === '111' ? ['Dr A', '111', ${JSON.stringify(profileCenter)}] : undefined`);
  return { tabs, run };
}

{ // empty center on the page -> filled from the profile
  const w = world('Riqqa');
  assert.strictEqual(w.run("saveData({name: 'Dr A', id: '111', centers: '', date: '2026-12-05', shift: 'Am', period: 'Start'})"), true);
  assert.strictEqual(w.tabs.Permission[1][2], '111');
  assert.strictEqual(w.tabs.Permission[1][3], 'Riqqa');
  assert.strictEqual(w.run("saveData2({name2: 'Dr A', id2: '111', centers2: ' ', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '1', question2b: 'No'})"), true);
  assert.strictEqual(w.tabs.SickLeave[1][3], 'Riqqa');
  try { w.run("saveData3({name3: 'Dr A', id3: '111', centers3: '', question3: 'Vacation', fromDate: '2027-02-01', to: '2027-02-03', numberOf3: '3', question3b: 'No'})"); } catch (e) {}
  assert.strictEqual(w.tabs.Vacation[2][3], 'Riqqa');
  // إعلام عودة copies the Vacation row, whose center is empty -> filled from the profile
  try { w.run("saveReturnNotice({id: '111', code: 'C-7', dueDate: '2027-01-20'})"); } catch (e) {}
  assert.strictEqual(w.tabs.EqrarAwdah[1][3], 'Riqqa');
}
{ // a center sent by the page is kept as is (no profile lookup needed)
  const w = world('Profile Center');
  assert.strictEqual(w.run("saveData({name: 'Dr A', id: '111', centers: 'Fintas', date: '2026-12-05', shift: 'Am', period: 'Start'})"), true);
  assert.strictEqual(w.tabs.Permission[1][3], 'Fintas');
}
{ // profile center also empty -> refused, nothing written
  const w = world('');
  assert.match(w.run("saveData({name: 'Dr A', id: '111', centers: '', date: '2026-12-05', shift: 'Am', period: 'Start'})"), /^MISSING_FIELDS/);
  assert.match(w.run("saveData2({name2: 'Dr A', id2: '111', centers2: '', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '1', question2b: 'No'})"), /^MISSING_FIELDS/);
  assert.match(w.run("saveData3({name3: 'Dr A', id3: '111', centers3: '', question3: 'Vacation', fromDate: '2027-02-01', to: '2027-02-03', numberOf3: '3', question3b: 'No'})"), /^MISSING_FIELDS/);
  assert.match(w.run("saveReturnNotice({id: '111', code: 'C-7', dueDate: '2027-01-20'})"), /^MISSING_FIELDS/);
  ['Permission', 'SickLeave', 'EqrarAwdah'].forEach(t => assert.strictEqual(w.tabs[t].length, 1, t));
  assert.strictEqual(w.tabs.Vacation.length, 2);
}
{ // any other required field empty -> refused too (the server never writes an incomplete row)
  const w = world('Riqqa');
  assert.match(w.run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '', shift: 'Am', period: 'Start'})"), /^MISSING_FIELDS/);
  assert.strictEqual(w.tabs.Permission.length, 1);
}
{ // ID-2026: the ID comes from the browser -> an empty one is refused, nothing written
  const w = world('Riqqa');
  assert.match(w.run("saveData({name: 'Dr A', id: '', centers: 'Riqqa', date: '2026-12-05', shift: 'Am', period: 'Start'})"), /^MISSING_FIELDS:C/);
  assert.match(w.run("saveData2({name2: 'Dr A', id2: ' ', centers2: 'Riqqa', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '1', question2b: 'No'})"), /^MISSING_FIELDS:C/);
  assert.strictEqual(w.tabs.Permission.length, 1); assert.strictEqual(w.tabs.SickLeave.length, 1);
  // Weekend Duty center is the DUTY center the person picks: an empty one is refused, never guessed from the profile
  assert.match(w.run("saveData5({name5: 'Dr A', id5: '111', centers5: '', date5: '2027-01-16', nameOfColleague5: 'Dr B', otherColleague: 'Fintas Am', date5b: '2027-01-17'})"), /^MISSING_FIELDS:D/);
  assert.strictEqual(w.tabs.WeekendDutyChange.length, 1);
}
// the page handles MISSING_FIELDS in all 5 submit flows (it must not show "Thank you")
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
assert.strictEqual((html.match(/if \(isMissingFields\((r|result)\)\)/g) || []).length, 5, 'MISSING_FIELDS handled in 5 flows');
console.log('missing tests passed');
