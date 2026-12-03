// Submit speed: (a) the duplicate check reads only the columns it compares (+ the cancel flag);
// (b) a submit never reads the sheet after its write (a read there waits for the whole recalculation);
// (c) applyPermissionSpeedFix: aborts on unexpected formulas, applies when results match, rolls back otherwise.
// Usage: node tests/speed.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');
let quotaChecks = 0;

function load(extra) {
  const ctx = vm.createContext({});
  Object.assign(ctx, {
    Utilities: { formatDate: d => d.toISOString().slice(0, 10) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    MailApp: { sendEmail: () => {}, getRemainingDailyQuota: () => { quotaChecks++; return 1; } },
    Logger: { log: () => {} }, console: { log: () => {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    Session: { getActiveUser: () => ({ getEmail: () => 'owner@x' }) },
    ScriptApp: { getProjectTriggers: () => [] },
  }, extra);
  vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
  return s => vm.runInContext(s, ctx);
}

// ---------- (a) + (b) ----------
{
  const log = [];        // every sheet access, in order
  let written = false;
  const rows = [Array(16).fill('h'), Object.assign(Array(16).fill(''), { 2: '999', 3: 'X' })];
  const sheet = name => ({
    getLastRow: () => { log.push((written ? 'AFTER ' : '') + name + ' getLastRow'); return rows.length; },
    getRange: (r, c, n, w) => ({
      getValues: () => { log.push((written ? 'AFTER ' : '') + `${name} read c${c} w${w}`); return rows.slice(r - 1, r - 1 + n).map(x => x.slice(c - 1, c - 1 + w)); },
      setValue: () => {},
    }),
    appendRow: row => { written = true; rows.push(row); log.push(name + ' WRITE'); },
  });
  const run = load({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheet(n), getSpreadsheetTimeZone: () => 'Asia/Riyadh' }), flush: () => {} },
    __log: msg => log.push((written ? 'AFTER ' : '') + msg),
  });
  run("getEmailSettings = () => { __log('settings'); return { targetEmail: 'x', subjectEmail: 'y', senderName: 'z' }; }");

  assert.strictEqual(run("saveData({name: 'Dr A', id: '111', centers: 'Riqqa', date: '2026-12-05', shift: 'Am', period: 'Start'})"), true);
  // (a) the duplicate check read cols C..G (3..7) and the cancel flag P (16) only
  const reads = log.filter(x => / read c/.test(x) && !/^AFTER/.test(x));
  // ONE read covering C..P (compared cols C-G + cancel flag P): measured 1.6 s vs 2.8 s for two separate reads
  assert.deepStrictEqual(reads, ['Permission read c3 w14'], 'duplicate check reads: ' + JSON.stringify(reads));
  // (b) email settings were read BEFORE the write, and nothing touched the sheet after it
  assert.ok(log.indexOf('settings') > -1 && log.indexOf('settings') < log.indexOf('Permission WRITE'), JSON.stringify(log));
  const after = log.filter(x => /^AFTER .*(read|getLastRow)/.test(x));
  assert.deepStrictEqual(after, [], 'reads after the write: ' + JSON.stringify(after));

  // (d) no submit checks or writes the mail quota any more (an hourly trigger does it)
  assert.strictEqual(quotaChecks, 0, 'saveData checked the mail quota');
  // same for Sick Leave and Weekend Duty Change
  for (const call of [
    "saveData2({name2: 'Dr A', id2: '111', centers2: 'Riqqa', date2: '2026-12-01', question2: 'Sick Leave', numberOf2: '1', question2b: 'No'})",
    "saveData5({name5: 'Dr A', id5: '111', centers5: 'Riqqa Am', date5: '2027-01-16', nameOfColleague5: 'Dr B', otherColleague: 'Fintas Am', date5b: '2027-01-17'})",
  ]) {
    log.length = 0; written = false;
    assert.strictEqual(run(call), true);
    assert.ok(log.indexOf('settings') > -1 && log.indexOf('settings') < log.findIndex(x => / WRITE$/.test(x)), call + ' ' + JSON.stringify(log));
    assert.deepStrictEqual(log.filter(x => /^AFTER .*(read|getLastRow)/.test(x)), [], call);
  }
}

// ---------- (c) applyPermissionSpeedFix ----------
const OLD_CMF = '=FILTER(Permission!C[1]:C[9],ISBETWEEN(Permission!C[4]:C[4],show_this_month!R[-1]C[6],EOMONTH(show_this_month!R[-1]C[6],0)),Permission!C[9]:C[9]="Approved by Team Leader")';
const OLD_HF = '=FILTER(Permission!C[1]:C[9],ISBETWEEN(Permission!C[4]:C[4],show_History!R[-1]C[5],EOMONTH(show_History!R[-1]C[5],0)),Permission!C[9]:C[9]="Approved by Team Leader")';
const OLD_N = '=IFERROR(INDEX(show_this_month!R2C[-9]:C[-9],MATCH(R[0]C[-12],show_this_month!R2C1:C1,0)))';
function fixWorld({ cmf = OLD_CMF, changeAfter = false } = {}) {
  const state = { cmf, hf: OLD_HF, n: [[OLD_N], [OLD_N], [OLD_N]], set: [], applied: false };
  const disp = (name, r, c, n, w) => {
    // values the sheet "shows"; after the fix they stay the same unless changeAfter
    const base = { current_month_filter: [['Dr A', '111', 'Riqqa', '05/12/2026', 'Am', 'Start', 'Pr1', 'desc', 'Approved by Team Leader']],
                   History_filter: [['Dr A', '111', 'Riqqa', '05/11/2026', 'Am', 'End', 'Pr2', 'desc', 'Approved by Team Leader']],
                   show_this_month: [['Dr A', '', '1', '0', '1']], show_History: [['Dr A', '', '0', '1', '1']],
                   Permission: [['1'], ['1'], ['']] }[name];
    let v = JSON.parse(JSON.stringify(base));
    if (state.applied && (name === 'current_month_filter' || name === 'History_filter')) v.forEach(x => { x[6] = ''; x[7] = ''; });
    if (state.applied && changeAfter && name === 'show_this_month') v[0][4] = '2';
    return v;
  };
  const sheet = name => ({
    getLastRow: () => (name === 'Permission' ? 4 : 2),
    getMaxRows: () => (name === 'Permission' ? 7 : 3),
    getRange: (r, c, n, w) => ({
      getFormulaR1C1: () => name === 'current_month_filter' ? state.cmf : state.hf,
      getFormulasR1C1: () => state.n,
      getFormulas: () => state.n.map(x => ['A1:' + x[0]]),
      getDisplayValues: () => disp(name, r, c, n, w),
      setFormula: f => { state.set.push(name + '!' + f.slice(0, 15)); state.applied = true; },
      setFormulasR1C1: f => { state.set.push(name + " restore N"); },
      setFormulaR1C1: f => { state.set.push(name + ' restore ' + f.slice(0, 8)); },
      clearContent: () => { state.set.push(name + ' clear N rows ' + n); },
    }),
  });
  const run = load({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheet(n), getOwner: () => ({ getEmail: () => 'owner@x' }), getEditors: () => [] }), flush: () => {} },
  });
  return { state, run };
}
{ // formulas not as expected -> nothing changed
  const { state, run } = fixWorld({ cmf: '=SOMETHING_ELSE()' });
  assert.match(run('applyPermissionSpeedFix_(true, true)'), /STOPPED/);
  assert.deepStrictEqual(state.set, []);
}
{ // results identical -> applied, not rolled back
  const { state, run } = fixWorld();
  const out = run('applyPermissionSpeedFix_(true, true)');
  assert.match(out, /APPLIED/);
  assert.ok(!state.set.some(x => /restore/.test(x)), JSON.stringify(state.set));
  assert.ok(state.set.some(x => /^Permission clear N/.test(x)));
}
{ // a result changed -> rolled back to the old formulas
  const { state, run } = fixWorld({ changeAfter: true });
  const out = run('applyPermissionSpeedFix_(true, true)');
  assert.match(out, /ROLLED BACK/);
  assert.ok(state.set.some(x => /restore/.test(x)), JSON.stringify(state.set));
}
{ // fix 1 only: N is never cleared or rewritten
  const { state, run } = fixWorld();
  assert.match(run('applyPermissionLoopFix()'), /APPLIED \(fix 1 only: the two filters\)/);
  assert.ok(!state.set.some(x => /Permission/.test(x)), JSON.stringify(state.set));
}
{ // fix 2 only: filters untouched, N cleared down to max rows (pre-filled copies below the data)
  const { state, run } = fixWorld({ cmf: '=ALREADY_FIXED()' });
  assert.match(run('applyPermissionSpeedFix_(false, true)'), /APPLIED \(fix 2 only/);
  assert.ok(state.set.includes('Permission clear N rows 6'), JSON.stringify(state.set));
  assert.ok(!state.set.some(x => /filter/.test(x)), JSON.stringify(state.set));
}
{ // fix 2 rollback restores N
  const { state, run } = fixWorld({ cmf: '=ALREADY_FIXED()', changeAfter: true });
  assert.match(run('applyPermissionSpeedFix_(false, true)'), /ROLLED BACK/);
  assert.ok(state.set.includes('Permission restore N'), JSON.stringify(state.set));
}
{ // fix 2 is dropped: its public entries refuse
  const { state, run } = fixWorld();
  assert.match(run('applyPermissionNFix()'), /DISABLED/);
  assert.match(run('applyPermissionSpeedFix()'), /DISABLED/);
  assert.deepStrictEqual(state.set, []);
}
{ // hourly quota trigger: admin-only, replaces any earlier one, writes the quota once now
  let created = [], deleted = 0, wrote = [], admin = true;
  const trig = { getHandlerFunction: () => 'updateMailQuota', getUniqueId: () => 'u1' };
  const run = load({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => ({ getRange: () => ({ setValue: v => wrote.push(v) }) }),
      getOwner: () => ({ getEmail: () => 'owner@x' }), getEditors: () => [] }), flush: () => {} },
    Session: { getActiveUser: () => ({ getEmail: () => admin ? 'owner@x' : '' }) },
    ScriptApp: { getProjectTriggers: () => [trig, { getHandlerFunction: () => 'other' }], deleteTrigger: () => { deleted++; },
      newTrigger: h => ({ timeBased: () => ({ everyHours: n => ({ create: () => { created.push(h + '/' + n + 'h'); } }) }) }) },
    MailApp: { getRemainingDailyQuota: () => 88 },
  });
  assert.match(run('installQuotaTrigger()'), /hourly/);
  assert.deepStrictEqual(created, ['updateMailQuota/1h']);
  assert.strictEqual(deleted, 1);
  assert.deepStrictEqual(wrote, [88]);
  admin = false;
  assert.throws(() => run('installQuotaTrigger()'), /Not authorized/);
  assert.throws(() => run('updateMailQuota()'), /Not authorized/);
}
console.log('speed tests passed');
