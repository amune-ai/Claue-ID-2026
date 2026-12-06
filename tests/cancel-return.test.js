// Cancellation ticks can't be duplicated or flipped by a re-send; إعلام عودة refuses the same ID + Code + Due Date.
// Usage: node tests/cancel-return.test.js
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const ctx = vm.createContext({});
const D = vm.runInContext('Date', ctx);
const pad = n => String(n).padStart(2, '0');

// Permission row 2 (key "K1") belongs to ID 111; col P (16) = cancel flag
const perm = [Array(16).fill('h'), ['K1', 'Dr A', '111', 'Riqqa', '2026-12-05', 'Am', 'Start', '', '', 'Pending', '', '', '', '', '', '']];
const cancelPerm = [['h']];
// Vacation (for إعلام عودة): col C ID, col J (10) Code; EqrarAwdah: I (9) due date, J (10) code
const vac = [Array(24).fill('h'), Object.assign(Array(24).fill(''), { 1: 'Dr B', 2: '222', 3: 'Riqqa', 9: 'C-9' }),
  Object.assign(Array(24).fill(''), { 1: 'Dr A', 2: '111', 3: 'Riqqa', 9: 'C-7' })];
const eqrar = [Array(56).fill('h'), Object.assign(Array(56).fill(''), { 0: new D(2026, 10, 1), 2: '111', 8: new D(2027, 0, 20), 9: 'C-7' })];
let locks = 0, unlocks = 0;

const vacReads = [];
function sheet(rows) {
  return {
    getLastRow: () => rows.length,
    getLastColumn: () => rows[0].length,
    getRange: (r, c, n, w) => {
      if (r === 'J:J') return { createTextFinder: t => ({ matchEntireCell: () => ({ findAll: () =>
        rows.map((x, i) => [x, i + 1]).filter(([x]) => String(x[9]).toLowerCase() === String(t).toLowerCase()).map(([, row]) => ({ getRow: () => row })) }) }) };
      if (typeof r === 'string') return { getValues: () => rows.map(x => [x[0]]) }; // "A:A"
      if (n === undefined) return { setValue: v => { rows[r - 1][c - 1] = v; }, clear: () => { rows[r - 1][c - 1] = ''; } };
      const get = () => { if (rows === vac) vacReads.push(n); return rows.slice(r - 1, r - 1 + n).map(x => { const o = x.slice(c - 1, c - 1 + w); while (o.length < w) o.push(''); return o; }); };
      return { getValues: get, getDisplayValues: () => get().map(x => x.map(String)),
               setValues: v => { rows[r - 1] = v[0].concat(Array(56).fill('')).slice(0, 56); } };
    },
    appendRow: row => rows.push(row),
    deleteRow: r => rows.splice(r - 1, 1),
  };
}
const tabs = { Permission: sheet(perm), 'Cancellation Permission': sheet(cancelPerm), Vacation: sheet(vac), EqrarAwdah: sheet(eqrar) };
const book = { getSheetByName: n => tabs[n], getSpreadsheetTimeZone: () => 'Asia/Riyadh' };
Object.assign(ctx, {
  SpreadsheetApp: { getActiveSpreadsheet: () => book, flush: () => {} },
  Utilities: { formatDate: d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) },
  LockService: { getScriptLock: () => ({ waitLock: () => { locks++; }, releaseLock: () => { unlocks++; } }) },
  DriveApp: { getFolderById: () => { throw new Error('no Drive in tests'); } },
  Logger: { log: () => {} }, console: { log: () => {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
});
vm.runInContext(fs.readFileSync(__dirname + '/../Code.js', 'utf8'), ctx);
const run = s => vm.runInContext(s, ctx);
const tick = want => run(`setStatus('Permission', '111', 'K1', 'Dr A', '111', 'Riqqa', '2026-12-05', 'Am', 'Start', '', '', 'Pending'${want ? `, '${want}'` : ''})`);

// cancel, then a re-send of the same cancel: still ONE row, still cancelled
assert.strictEqual(tick('cancel'), 'Data Submitted');
assert.strictEqual(tick('cancel'), 'Data Submitted');
assert.strictEqual(cancelPerm.length - 1, 1);
assert.strictEqual(perm[1][15], 'Submitted');
// undo, then a re-send of the same undo: removed once, stays removed
assert.strictEqual(tick('undo'), 'Data Deleted');
assert.strictEqual(tick('undo'), 'Data Deleted');
assert.strictEqual(cancelPerm.length - 1, 0);
assert.strictEqual(perm[1][15], '');
// an old page (no want) still toggles
assert.strictEqual(tick(), 'Data Submitted');
assert.strictEqual(tick(), 'Data Deleted');

// إعلام عودة: same Code + same Due Date -> DUPLICATE, nothing written, no PDF work
assert.strictEqual(run("saveReturnNotice({id: '111', code: 'C-7', dueDate: '2027-01-20'})"), 'DUPLICATE');
assert.strictEqual(eqrar.length, 2);
// same Code, corrected Due Date -> written (the PDF step then fails here: no Drive in tests)
assert.throws(() => run("saveReturnNotice({id: '111', code: 'C-7', dueDate: '2027-01-21'})"), /no Drive/);
assert.strictEqual(eqrar.length, 3);
assert.deepStrictEqual([eqrar[2][2], eqrar[2][8], eqrar[2][9]], ['111', '2027-01-21', 'C-7']);
// ...and re-sending that one is now refused
assert.strictEqual(run("saveReturnNotice({id: '111', code: 'C-7', dueDate: '2027-01-21'})"), 'DUPLICATE');

// the vacation is found by searching the Code: never a full read of Vacation (only single rows)
assert.ok(vacReads.length > 0 && vacReads.every(n => n === 1), 'Vacation reads: ' + JSON.stringify(vacReads));
assert.throws(() => run("saveReturnNotice({id: '111', code: 'C-9', dueDate: '2027-01-22'})"), /Vacation code not found/);
assert.throws(() => run("saveReturnNotice({id: '111', code: 'NOPE', dueDate: '2027-01-22'})"), /Vacation code not found/);

assert.ok(locks > 0); assert.strictEqual(locks, unlocks);
console.log('cancel-return tests passed');
