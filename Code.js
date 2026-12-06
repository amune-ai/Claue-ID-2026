

// ===== READ-ONLY diagnostic: requests saved with an empty ID (col C) or Center (col D) (2026-12-07; editor only) =====
// For each request tab: empty-ID / empty-center rows per month and examples. For an empty center it shows the
// person's profile center (Data col C, found by name) and whether it EXACTLY exists in "Set Dropdown" col A:
// the page's locked center dropdown can only show a value that is in that list, else it stays empty.
function diagnoseMissingFields() {
  requireAdmin_();
  var out = ['MISSING FIELDS REPORT ' + new Date().toISOString()];
  var tz = ss.getSpreadsheetTimeZone();
  var list = ss.getSheetByName('Set Dropdown');
  var centers = list.getRange(2, 1, Math.max(list.getLastRow() - 1, 1), 1).getDisplayValues().map(function (x) { return x[0]; }).filter(String);
  var data = ss.getSheetByName('Data'), dRows = data.getRange(2, 1, data.getLastRow() - 1, 3).getDisplayValues();
  var profile = {}; dRows.forEach(function (r) { if (r[0]) profile[String(r[0]).trim()] = r[2]; });
  var info = ss.getSheetByName('Information'), iRows = info.getRange(2, 1, info.getLastRow() - 1, 2).getDisplayValues();
  var idByName = {}; iRows.forEach(function (r) { if (r[0]) idByName[String(r[0]).trim()] = r[1]; });
  var why = function (c) {
    if (c === undefined) return 'name not found in Data';
    if (!String(c).trim()) return 'profile center is EMPTY';
    if (centers.indexOf(c) > -1) return 'profile center IS in the list';
    var low = function (x) { return String(x).trim().replace(/\s+/g, ' ').toLowerCase(); };
    if (centers.some(function (x) { return low(x) === low(c); })) return 'profile center differs only by spaces/capitals';
    if (/&/.test(c)) return 'profile center contains "&"';
    return 'profile center NOT in the Set Dropdown list';
  };
  out.push('Set Dropdown col A has ' + centers.length + ' centers');
  ['Permission', 'SickLeave', 'Vacation', 'WeekendDutyChange', 'EqrarAwdah', 'DailyDutyChange'].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    var n = sh ? sh.getLastRow() - 1 : 0;
    if (n < 1) return;
    var ts = sh.getRange(2, 1, n, 1).getValues(), d = sh.getRange(2, 1, n, 4).getDisplayValues();
    var total = 0, noId = [], noCenter = [], months = {}, reasons = {}, centerVals = {};
    d.forEach(function (r, i) {
      if (!String(r[0]).trim()) return;
      total++;
      var m = ts[i][0] instanceof Date ? Utilities.formatDate(ts[i][0], tz, 'yyyy-MM') : '?';
      var nm = String(r[1]).trim();
      if (!String(r[2]).trim()) { noId.push(i + 2); (months[m] = months[m] || [0, 0])[0]++; }
      if (!String(r[3]).trim()) {
        noCenter.push(i + 2); (months[m] = months[m] || [0, 0])[1]++;
        var w = why(profile[nm]); reasons[w] = (reasons[w] || 0) + 1;
        if (profile[nm] !== undefined) centerVals[JSON.stringify(profile[nm])] = (centerVals[JSON.stringify(profile[nm])] || 0) + 1;
      }
    });
    out.push('\n## ' + name + ': ' + total + ' rows | empty ID: ' + noId.length + ' | empty center: ' + noCenter.length);
    if (!noId.length && !noCenter.length) return;
    out.push('per month [empty ID, empty center]: ' + JSON.stringify(months));
    if (noCenter.length) {
      out.push('empty-center reasons: ' + JSON.stringify(reasons));
      out.push('their profile centers (value: count): ' + Object.keys(centerVals).slice(0, 12).map(function (k) { return k + ': ' + centerVals[k]; }).join(' | '));
    }
    noId.slice(-5).forEach(function (r) { var x = d[r - 2]; out.push('  empty ID  row ' + r + ' | ' + x[0] + ' | ' + x[1] + ' | name→ID in Information: ' + (idByName[String(x[1]).trim()] || 'not found')); });
    noCenter.slice(-5).forEach(function (r) { var x = d[r - 2]; out.push('  empty ctr row ' + r + ' | ' + x[0] + ' | ID ' + x[2] + ' | profile center ' + JSON.stringify(profile[String(x[1]).trim()]) + ' → ' + why(profile[String(x[1]).trim()])); });
  });
  Logger.log(out.join('\n'));
  return out.join('\n');
}
