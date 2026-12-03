// applyVacationLoopFix: one formula cell (Approved_Vacations!A2); stop if unexpected, apply if results identical
// (except Approved_Vacations col K, blank by design), restore the single old formula otherwise.
// Usage: node tests/vacation-fix.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const OLD = '=FILTER(Vacation!C[0]:C[17],Vacation!C[12]:C[12]="Approved by Admin")';

function world({ formula = OLD, changeAfter = false, zero300 = false } = {}) {
  const state = { formula, set: [], applied: false, zero300 };
  const data = {
    Approved_Vacations: () => [Array.from({ length: 18 }, (_, i) => i === 10 ? (state.applied ? '' : 'desc') : 'v' + i)],
    Vacation_Summary: () => [Array.from({ length: 25 }, (_, i) => (state.applied && changeAfter && i === 15) ? '9' : 's' + i)],
    Vackhafarat: () => [['a', 'b', 'c']],
    // 433 Vacation rows (sheet rows 2..434); row 434's T is empty and its K loses the loop's "0" after the fix
    Vacation: (c) => Array.from({ length: 433 }, (_, i) => {
      const row = i + 2;
      if (c === 20) return [row === 434 || row === 300 ? '' : '1'];
      if (row === 434 || (row === 300 && state.zero300)) return [state.applied ? 'desc (Arathe) = ' : 'desc (Arathe) = 0'];
      return ['desc (Arathe) = 1'];
    }),
  };
  const sheet = name => ({
    getLastRow: () => (name === 'Vacation' ? 434 : 3), getLastColumn: () => ({ Approved_Vacations: 18, Vacation_Summary: 25, Vackhafarat: 3, Vacation: 71 }[name]),
    getRange: (r, c, n, w) => ({
      getFormulaR1C1: () => state.formula,
      getDisplayValues: () => data[name](c),
      setFormula: f => { state.set.push('new'); state.applied = true; },
      setFormulaR1C1: f => { state.set.push('restore ' + f.slice(0, 7)); state.applied = false; },
    }),
  });
  const ctx = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: n => sheet(n), getOwner: () => ({ getEmail: () => 'o' }), getEditors: () => [] }), flush: () => {} },
    Session: { getActiveUser: () => ({ getEmail: () => 'o' }) }, ScriptApp: { getProjectTriggers: () => [] },
    Logger: { log: () => {} }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
  });
  vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
  return { state, run: s => vm.runInContext(s, ctx) };
}
{ const w = world({ formula: '=SOMETHING()' });
  assert.match(w.run('applyVacationLoopFix()'), /STOPPED/); assert.deepStrictEqual(w.state.set, []); }
{ // ID 2026 has no user-accepted rows: the loop's "0 -> empty" change on row 434 restores the old formula
  const w = world();
  const out = w.run('applyVacationLoopFix()');
  assert.match(out, /ROLLED BACK/); assert.match(out, /row 434/); assert.deepStrictEqual(w.state.set, ['new', 'restore =FILTER']); }
{ // the same pattern on a row the user did NOT accept -> restored
  const w = world({ zero300: true });
  const out = w.run('applyVacationLoopFix()');
  assert.match(out, /ROLLED BACK/); assert.match(out, /row 300/); }
{ const w = world({ changeAfter: true });
  const out = w.run('applyVacationLoopFix()');
  assert.match(out, /ROLLED BACK/); assert.deepStrictEqual(w.state.set, ['new', 'restore =FILTER']); }
console.log('vacation-fix tests passed');
