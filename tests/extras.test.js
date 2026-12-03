// removePermissionExtras: checks, refuses when something reads S/PermissionRev, clears only the 2 cells.
// Usage: node tests/extras.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');
function world({ s2 = '=FILTER(R[0]C[-18]:C[-12], COUNTIFS(R[0]C[-17]:C[-17],…))', rev = '=SORT(Permission!R[0]C[0]:C[14],1,0)', reader = null } = {}) {
  const cleared = [];
  const cells = { 'Permission!S2': { r1c1: s2, a1: '=FILTER(A2:G, COUNTIFS(…))' }, 'PermissionRev!A2': { r1c1: rev, a1: '=SORT(Permission!A2:O,1,0)' } };
  const tabs = { Permission: [['', ''], ['', '']], PermissionRev: [['h'], ['x']], Other: [[reader || '=1+1']] };
  const sheet = name => ({
    getName: () => name, getLastRow: () => tabs[name].length, getLastColumn: () => tabs[name][0].length,
    getRange: (r, c, n, w) => typeof r === 'string'
      ? { getFormulaR1C1: () => cells[name + '!' + r].r1c1, getFormula: () => cells[name + '!' + r].a1,
          clearContent: () => { cleared.push(name + '!' + r); cells[name + '!' + r].a1 = ''; cells[name + '!' + r].r1c1 = ''; } }
      : n ? { getFormulas: () => tabs[name] } : { getA1Notation: () => 'R' + r + 'C' + c },
  });
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheet(n), getSheets: () => Object.keys(tabs).map(sheet), getOwner: () => ({ getEmail: () => 'o' }), getEditors: () => [] }), flush: () => {} },
    Session: { getActiveUser: () => ({ getEmail: () => 'o' }) }, ScriptApp: { getProjectTriggers: () => [] },
    Logger: { log: () => {} }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  });
  vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
  return { cleared, run: s => vm.runInContext(s, ctx) };
}
{ const w = world(); const out = w.run('removePermissionExtras()');
  assert.match(out, /REMOVED/); assert.match(out, /Permission!S2 was: =FILTER/); assert.deepStrictEqual(w.cleared, ['Permission!S2', 'PermissionRev!A2']); }
for (const [opt, why] of [[{ s2: '=OTHER()' }, 'S2 differs'], [{ rev: '=OTHER()' }, 'Rev differs'],
                          [{ reader: '=COUNTA(PermissionRev!A:A)' }, 'a formula reads PermissionRev'], [{ reader: '=SUM(Permission!S2:S)' }, 'a formula reads Permission!S']]) {
  const w = world(opt); const out = w.run('removePermissionExtras()');
  assert.match(out, /STOPPED/, why); assert.deepStrictEqual(w.cleared, [], why);
}
console.log('extras tests passed');
