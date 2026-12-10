// Attendance table: "Total Start Permissions Per/Month", "Total End Permissions Per/Month" and
// "Total Sick Leaves Submitted Per/Month" rows are hidden (2026-12-10, same as ID 2027 @82).
// The cells must still EXIST: the profile loop writes data3..data17 after login.
// Usage: node tests/attendance.test.js
const fs = require('fs'), assert = require('assert');
const html = fs.readFileSync(__dirname + '/../index.html', 'utf8');
const row = id => { const i = html.indexOf('id="' + id + '"'); assert.ok(i > -1, id + ' exists'); return html.slice(html.lastIndexOf('<tr', i), i); };
for (const id of ['data3', 'data4']) assert.match(row(id), /^<tr style="display:none">/, id + ' row hidden');
for (const id of ['data5', 'data6', 'data7', 'data8', 'data9']) assert.doesNotMatch(row(id), /display:none/, id + ' row visible');
console.log('attendance tests passed');
