function doGet(e) {
  var template = HtmlService.createTemplateFromFile("index");

  // These dropdown option lists are only used by <?!= ... ?> scriptlets in index.html,
  // so they only need to be computed here (once, per page load) instead of as
  // top-level statements that would otherwise re-run on every single google.script.run call.
  var options = getAllDropdownOptions();
  template.centerOptions = options.centerOptions;
  template.doctorNameOptions = options.doctorNameOptions;
  template.weekendCentersOptions = options.weekendCentersOptions;
  template.cancellationOfOptions = options.cancellationOfOptions;

  // Used by the "Reload" link (<?!= url ?>) shown on an invalid ID in index.html.
  template.url = ScriptApp.getService().getUrl();

  return template.evaluate()
  .setTitle("ID - Profile")
  .addMetaTag('viewport', 'width=device-width, initial-scale=1')
  .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
};

let ss = SpreadsheetApp.getActiveSpreadsheet();

// Reads Settings!C1:C3 in a single call, on demand, instead of 3 separate
// getValue() calls that used to run at load time on EVERY script execution.
function getEmailSettings(){
  var vals = ss.getSheetByName('Settings').getRange('C1:C3').getValues();
  return { targetEmail: vals[0][0], subjectEmail: vals[1][0], senderName: vals[2][0] };
}

function getUserInformation(){
  let sheet = ss.getSheetByName('Information');
  let data = sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getDisplayValues();
  return data;
}

// The person's center from their profile (Data col C), used when the page sends an empty center.
function profileCenter_(id) {
  var row = getData(String(id == null ? '' : id).trim());
  return row ? String(row[2] == null ? '' : row[2]).trim() : '';
}

function getData(keyword){
  let info = getUserInformation(); // read the Information sheet only once
  let indexID = info.map(d => d[1]).indexOf(keyword);
  if(indexID > -1){
    let sheet = ss.getSheetByName('Data');
    let data = sheet.getRange(2,1,sheet.getLastRow()-1,sheet.getLastColumn()).getDisplayValues();
    let indexName = data.map(d => d[0]).indexOf(info[indexID][0]);
    return data[indexName];
  }else{
    return undefined;
  }
}

// ===== Duplicate guard (all request tabs) =====
// Same fix as ID 2027 @47: there the request tabs had 1,399 duplicates (~82% the same request re-sent
// within minutes after a slow save / error / dropped connection), while the Cancellation tabs, which
// check "already there?" first, had 0. So: same person + same request already
// saved and not cancelled -> nothing is written, no email, the page says "already submitted".
// A rejected request still blocks an identical one (user's choice); only a cancelled one frees it.
function sameValue_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  var s = String(v == null ? '' : v).trim().toLowerCase();
  return /^-?\d+(\.\d+)?$/.test(s) ? String(Number(s)) : s;
}
// row = the new row (A timestamp, B name, C ID, ...): compared from col C on, or only on keyCols (1-based) when given.
// cancelCol = col holding "Submitted" when cancelled.
function isDuplicate_(sheet, row, cancelCol, keyCols) {
  var n = sheet.getLastRow() - 1;
  if (n < 1) return false;
  var tz = ss.getSpreadsheetTimeZone();
  var cols = keyCols || row.slice(2).map(function (_, i) { return i + 3; });
  var want = cols.map(function (c) { return sameValue_(row[c - 1], tz); });
  // ONE read covering the compared columns and the cancel flag. Measured on Permission (2026-12-03): each read
  // costs ~1.6 s by ROWS, almost regardless of width (1 col 1.8 s, 14 cols 1.6 s), so one read beats two (2.8 s),
  // and reading a person's rows one by one is far worse (72 rows: 10.7 s).
  var first = Math.min.apply(null, cols.concat(cancelCol ? [cancelCol] : []));
  var last = Math.max.apply(null, cols.concat(cancelCol ? [cancelCol] : []));
  var data = sheet.getRange(2, first, n, last - first + 1).getValues();
  return data.some(function (r) {
    if (cancelCol && String(r[cancelCol - first]).trim() === 'Submitted') return false;
    for (var i = 0; i < cols.length; i++) if (sameValue_(r[cols[i] - first], tz) !== want[i]) return false;
    return true;
  });
}
// Check + write as one step under the script lock, so two saves at the same moment can't both pass.
// write(sheet) is optional (default appendRow); if it returns a value (e.g. 'LIMIT_REACHED') that is returned.
// Returns true when saved, 'DUPLICATE' when not. keyCols: see isDuplicate_.
function saveOnce_(sheetName, row, cancelCol, write, keyCols) {
  // Never write an incomplete row (2026-12-07): ID (C), center (D) and every compared field must be filled.
  // In ID-2026 the ID comes from the browser; an empty one used to be saved and had to be fixed by hand.
  var need = (keyCols || row.slice(2).map(function (_, i) { return i + 3; })).concat([3, 4]);
  var missing = need.filter(function (c, i, a) { return a.indexOf(c) === i && String(row[c - 1] == null ? '' : row[c - 1]).trim() === ''; });
  if (missing.length) return 'MISSING_FIELDS:' + missing.map(function (c) { return String.fromCharCode(64 + c); }).join(',');
  // Never read the sheet after the write here: the first read after a change waits for the whole recalculation.
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = ss.getSheetByName(sheetName);
    if (isDuplicate_(sheet, row, cancelCol, keyCols)) return 'DUPLICATE';
    if (write) { var r = write(sheet); if (r !== undefined) return r; }
    else sheet.appendRow(row);
    SpreadsheetApp.flush();
    return true;
  } finally {
    lock.releaseLock();
  }
}

function saveData(obj){
  // Read everything the submit needs BEFORE the write: the first read after it waits for the
  // whole recalculation (~49 s measured in ID 2026 on 2026-12-03), a write doesn't.
  let emailSettings = getEmailSettings();

  obj.centers = String(obj.centers == null ? '' : obj.centers).trim() || profileCenter_(obj.id); // never save an empty center
  var saved = saveOnce_('Permission', [new Date(),obj.name,obj.id,obj.centers,obj.date,obj.shift,obj.period], 16);
  if (saved !== true) return saved;

  //add send email function start from here (settings already read before the write)

  let body =
        "<body>" +
          ""
          + "<br />" + 'PERMISSION '
          // + "<br />" + "You have a new message from "+objData.input1          
          + "<br />"
          +'<table class="mb-4 ">'

          +'<tr>'
          +'<td width="135" VALIGN=TOP>Name</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+ obj.name +'</td>'

          +'</tr>'
          +'<tr>'
          +'<td width="135" VALIGN=TOP>ID</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+obj.id+'</td>'

          +'</tr>'
          +'<tr>'
          +'<td>Centers</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.centers+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.date+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Shift</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.shift+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Period</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.period+'</td>'                 
          +'</tr>'          
          // +'<tr>'
          // +'<td style="font-weight: bold" >Output Google Sheets</td>'
          // +'<td>:</td>'
          // +'<td id="studentNumber"><a target="_blank" href='+url+'>Click here</a></td>'                  
          // +'</tr>'

          +'</table>'        
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
                      emailSettings.targetEmail,
                      // objData.input2,
                      emailSettings.subjectEmail,
                      "",
                      {htmlBody: body, name: emailSettings.senderName}
                    );
  } catch (e) {
    // Data is already saved above; don't fail the whole request just because the email couldn't be sent.
    Logger.log('saveData: email send failed: ' + e.toString());
  }
//add send email function end here

  return true;
};

function saveData2(obj){
  let emailSettings = getEmailSettings(); // before the write (see saveData)
  obj.centers2 = String(obj.centers2 == null ? '' : obj.centers2).trim() || profileCenter_(obj.id2);
  var saved = saveOnce_('SickLeave', [new Date(),obj.name2,obj.id2,obj.centers2,obj.date2,obj.question2,obj.numberOf2,obj.question2b], 16);
  if (saved !== true) return saved;

  //add send email function start from here
  let body =
        "<body>" +
          ""
          + "<br />" + 'SICKLEAVE '
          // + "<br />" + "You have a new message from "+objData.input1          
          + "<br />"
          +'<table class="mb-4 ">'

          +'<tr>'
          +'<td width="135" VALIGN=TOP>Name</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+ obj.name2 +'</td>'

          +'</tr>'
          +'<tr>'
          +'<td width="135" VALIGN=TOP>ID</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+obj.id2+'</td>'

          +'</tr>'
          +'<tr>'
          +'<td>Centers</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.centers2+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.date2+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Sick Leave Type</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.question2+'</td>'                 
          +'</tr>' 

          +'</tr>'
          +'<tr>'
          +'<td>Number of Days</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.numberOf2+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Before/After Vacation ?</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.question2b+'</td>'                 
          +'</tr>'          

          +'</table>'       
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
                      emailSettings.targetEmail,
                      // objData.input2,
                      emailSettings.subjectEmail,
                      "",
                      {htmlBody: body, name: emailSettings.senderName}
                    );
  } catch (e) {
    Logger.log('saveData2: email send failed: ' + e.toString());
  }
//add send email function end here

  return true;
};

function saveData3(obj){
  let timestamp = new Date();
  let pdfID;
  let sheet = ss.getSheetByName('Vacation');
  let lastRow;
  obj.centers3 = String(obj.centers3 == null ? '' : obj.centers3).trim() || profileCenter_(obj.id3);
  let newRow = [timestamp, obj.name3, obj.id3, obj.centers3, obj.question3, obj.fromDate, obj.to, obj.numberOf3, obj.question3b];
  // Duplicate check first (col U = cancel flag), then the عرضي limit and the write, all under the lock.
  let saved = saveOnce_('Vacation', newRow, 21, function () {
    // Only for Vacation (عرضي) which is limited
    if (obj.question3 === "Vacation (عرضي)") {
      let sheetVac = ss.getSheetByName('aratheVacation');
      let data = sheetVac.getRange("C2:C" + sheetVac.getLastRow()).getValues(); // Take all IDs from C2 down
      let count = 0;
      for (let i = 0; i < data.length; i++) {
        if (data[i][0] == obj.id3) { // Compare with the submitted ID
          count++;
        }
      }
      if (count >= 4) {
        return "LIMIT_REACHED"; // Return a special code to be captured on the client.
      }
    }
    // Find the last row with actual data in column A (timestamp), ignoring formula-only rows
    lastRow = sheet.getRange("A:A").getValues().filter(String).length;
    sheet.getRange(lastRow + 1, 1, 1, 9).setValues([newRow]);
  });
  if (saved !== true) return saved;

  let templateId;
  let folderId;

  // === GENERATE PDF ===
  // Columns beyond I (Name, Civil ID, Nationality, ... - indices 48-54) are populated by
  // sheet formulas that look up obj.id3 in the Information sheet. Force those formulas to
  // recalculate now instead of blindly sleeping for a fixed 3 seconds.
  SpreadsheetApp.flush();

  console.log('obj.question3 result: ', obj.question3)
  // if(obj.question3 === "Vacation" || obj.question3 === "تمديد"){

  templateId = obj.question3 === "Vacation" || obj.question3 === "تمديد" ? '1xq161kF7zt5owlpsbdX3iTbJr9RHHKB0fDOrJABB3I4' : '1mdKOlv1ab7eB4es0dM-6qN_uz-Zr3m0yd9FH2Oxc7AY';

  folderId = obj.question3 === "Vacation" || obj.question3 === "تمديد" ? '1nn7JX9PIu8rMlpGLlenumR6UkBjnLdqt' : '1QJg2A67cEq7jvvSp3k4h2aC0PLduTxFn';

  // We already know exactly which row we just wrote (lastRow, 0-based) - no need to
  // re-read and scan the entire sheet by timestamp to find it again.
  let rowIndex = lastRow;
  {
    // Data found, now create PDF with replacement labels
    try {
      // Retrieve only the row we just wrote, not the whole sheet.
      let rowData = sheet.getRange(rowIndex + 1, 1, 1, sheet.getLastColumn()).getValues()[0];

      // Prepare mapping data to replace label in the template
      let replacements;
      if(obj.question3 === "Vacation" || obj.question3 === "تمديد"){
        replacements = {
          '{Timestamp}': rowData[0] ? formatDate(rowData[0], 'YYYY-MM-DD') : '',
          '{Name}': rowData[48] ? rowData[48].toString() : '',
          '{ID}': rowData[2] ? rowData[2].toString() : '',
          '{Civil ID}': rowData[49] ? rowData[49].toString() : '',   
          '{Nationality}': rowData[50] ? rowData[50].toString() : '',
          '{Job title}': rowData[51] ? rowData[51].toString() : '',       
          '{Mobile No.}': rowData[52] ? rowData[52].toString() : '',
          '{المركز}': rowData[53] ? rowData[53].toString() : '',   
          '{تاريخ التعيين بالوزارة}': rowData[54] ? formatDate(rowData[54], 'YYYY-MM-DD') : '',                       
          '{From Date}': rowData[5] ? formatDate(rowData[5], 'YYYY-MM-DD') : '',
          '{To Date}': rowData[6] ? formatDate(rowData[6], 'YYYY-MM-DD') : '',
          '{No.Days}': rowData[7] ? rowData[7] : ''
        };
      }else{
        console.log('rowData[27]: ',rowData[27])
        console.log('rowData[26]: ',rowData[26])
        replacements = {
          '{Day}': rowData[24] ? rowData[24] : '',
          '{From Date}': rowData[5] ? formatDate(rowData[5], 'YYYY-MM-DD') : '',          
          '{Name}': rowData[48] ? rowData[48].toString() : '',
          '{Civil ID}': rowData[49] ? rowData[49].toString() : '',          
          '{ID}': rowData[2] ? rowData[2].toString() : '',   
          '{Job title}': rowData[51] ? rowData[51].toString() : '',
          '{المركز}': rowData[53] ? rowData[53].toString() : '',                     
          '{ad}': rowData[27] ? rowData[27].toString() : '',      
          '{rd}': rowData[26] ? rowData[26].toString() : ''
        };        
      }  
      // } else {
      //   // Process AA and AB values directly from column T (index 19)
      //   let colT = rowData[19] !== "" && rowData[19] !== null ? Number(rowData[19]) : 0;
      //   let activeDays = Math.abs(Math.abs(colT + 1) - 4);   // AA column logic
      //   let remainingDays = Math.abs(colT + 1);               // AB column logic

      //   console.log('colT: ', colT);
      //   console.log('activeDays (AA): ', activeDays);
      //   console.log('remainingDays (AB): ', remainingDays);

      //   replacements = {
      //     '{Day}': rowData[24] ? rowData[24] : '',
      //     '{From Date}': rowData[5] ? formatDate(rowData[5], 'YYYY-MM-DD') : '',          
      //     '{Name}': rowData[48] ? rowData[48].toString() : '',
      //     '{Civil ID}': rowData[49] ? rowData[49].toString() : '',          
      //     '{ID}': rowData[2] ? rowData[2].toString() : '',   
      //     '{Job title}': rowData[51] ? rowData[51].toString() : '',
      //     '{المركز}': rowData[53] ? rowData[53].toString() : '',                     
      //     '{ad}': activeDays.toString(),      
      //     '{rd}': remainingDays.toString()
      //   };        
      // }      

      // Copy template Google Doc
      let template = DriveApp.getFileById(templateId);
      let copy = template.makeCopy(
        obj.name3 + ', ' + rowData[9] + ', ' + formatDate(rowData[5], 'YYYY-MM-DD'),
        DriveApp.getFolderById(folderId)
      );
      
      let doc = DocumentApp.openById(copy.getId());
      let body = doc.getBody();
      
      // Perform replacement for all labels in the document
      for (let label in replacements) {
        body.replaceText(label, replacements[label]);
      }
      
      doc.saveAndClose();
      
      // Convert document to PDF
      let pdfBlob = copy.getAs('application/pdf');
      let pdfFile = DriveApp.getFolderById(folderId).createFile(pdfBlob);
      
      // Delete unnecessary copies of documents (optional)
      DriveApp.getFileById(copy.getId()).setTrashed(true);
      
      // Get sharing link from PDF
      let pdfUrl = pdfFile.getUrl();
      pdfID = pdfFile.getId();

      // Update column BD (56th column, since A=1, B=2, ... BD=56) with PDF URL
      let lastCol = sheet.getLastColumn();
      if (lastCol < 56) {
        // Add a column if it doesn't exist until column BD
        sheet.insertColumns(lastCol + 1, 56 - lastCol);
      }
      
      // Update the cell in column BD (56) in the appropriate row (rowIndex + 1 because sheets are 1-based)
      sheet.getRange(rowIndex + 1, 56).setValue(pdfUrl);
      
    } catch (e) {
      Logger.log('Error generating PDF: ' + e.toString());
    }
  }
// }else{
//   //do nothing for now
// }

  // === Send Email (same as before) ===
  let emailSettings = getEmailSettings();
  let body =
        "<body>" +
          "<br />" + 'VACATION ' +
          "<br />" +
          '<table class="mb-4 ">'

          +'<tr><td width="135" VALIGN=TOP>Name</td><td width="20" VALIGN=TOP>:</td><td>'+ obj.name3 +'</td></tr>'
          +'<tr><td width="135" VALIGN=TOP>ID</td><td width="20" VALIGN=TOP>:</td><td>'+obj.id3+'</td></tr>'
          +'<tr><td>Centers</td><td>:</td><td>'+obj.centers3+'</td></tr>'
          +'<tr><td>Vacation Type</td><td>:</td><td>'+obj.question3+'</td></tr>'
          +'<tr><td>From Date</td><td>:</td><td>'+obj.fromDate+'</td></tr>'
          +'<tr><td>To</td><td>:</td><td>'+obj.to+'</td></tr>'
          +'<tr><td>Number of Days</td><td>:</td><td>'+obj.numberOf3+'</td></tr>'
          +'<tr><td>Weekend Duty ?</td><td>:</td><td>'+obj.question3b+'</td></tr>'

          +'</table>'      
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
      emailSettings.targetEmail,
      emailSettings.subjectEmail,
      "",
      {htmlBody: body, name: emailSettings.senderName}
    );
  } catch (e) {
    Logger.log('saveData3: email send failed: ' + e.toString());
  }

  return pdfID; // Return pdf id if saved successfully

}

// إعلام عودة (return-from-vacation notice): copies the Vacation row matching obj.code
// (col J) into EqrarAwdah - A: Timestamp, B-H + K-X: from Vacation, I: Due Date, J: Code,
// BD: PDF link.
// The Vacation row with this Code (col J) that belongs to this person (col C), or null. Searches the Code instead
// of reading the whole Vacation tab (3,140 x 71, seconds): TextFinder ~0.2 s + one row ~0.15 s (measured 2026-12-03).
function findVacationRow_(code, id) {
  var c = String(code == null ? '' : code).trim(), me = String(id == null ? '' : id).trim();
  if (!c) return null;
  var sh = ss.getSheetByName('Vacation'), w = sh.getLastColumn();
  var hits = sh.getRange('J:J').createTextFinder(c).matchEntireCell(true).findAll();
  for (var i = 0; i < hits.length; i++) {
    var row = sh.getRange(hits[i].getRow(), 1, 1, w).getValues()[0];
    if (String(row[9]).trim() === c && String(row[2]).trim() === me) return row;
  }
  return null;
}

function saveReturnNotice(obj) {
  // Match on ID (col C) too, so a user can only file a notice for their own vacation.
  let vacRow = findVacationRow_(obj.code, obj.id);
  if (!vacRow) throw new Error('Vacation code not found: ' + obj.code);

  let timestamp = new Date();
  let sheet = ss.getSheetByName('EqrarAwdah');
  let lastRow;
  let newRow = [timestamp].concat(vacRow.slice(1, 8), [obj.dueDate, obj.code], vacRow.slice(10, 24));
  if (!String(newRow[3]).trim()) newRow[3] = profileCenter_(obj.id); // the copied Vacation row had no center
  // Same person + same Code + same Due Date already filed -> nothing written, no PDF (user's rule 2026-12-02,
  // replaces the earlier "duplicates append"; a corrected Due Date is still accepted). Only C/I/J are compared:
  // the other columns are copies of the Vacation row and can change later (e.g. approval status).
  let saved = saveOnce_('EqrarAwdah', newRow, null, function () {
    lastRow = sheet.getRange("A:A").getValues().filter(String).length;
    sheet.getRange(lastRow + 1, 1, 1, 24).setValues([newRow]);
  }, [3, 9, 10]);
  if (saved !== true) return saved;

  // Template placeholders are filled straight from the Vacation row (same indices as saveData3).
  let replacements = {
    '{Timestamp}': formatDate(timestamp, 'YYYY-MM-DD'),
    '{Name}': vacRow[48] ? vacRow[48].toString() : '',
    '{ID}': vacRow[2] ? vacRow[2].toString() : '',
    '{Civil ID}': vacRow[49] ? vacRow[49].toString() : '',
    '{Nationality}': vacRow[50] ? vacRow[50].toString() : '',
    '{Job title}': vacRow[51] ? vacRow[51].toString() : '',
    '{Mobile No.}': vacRow[52] ? vacRow[52].toString() : '',
    '{المركز}': vacRow[53] ? vacRow[53].toString() : '',
    '{تاريخ التعيين بالوزارة}': vacRow[54] ? formatDate(vacRow[54], 'YYYY-MM-DD') : '',
    '{From Date}': vacRow[5] ? formatDate(vacRow[5], 'YYYY-MM-DD') : '',
    '{To Date}': vacRow[6] ? formatDate(vacRow[6], 'YYYY-MM-DD') : '',
    '{No.Days}': vacRow[7] ? vacRow[7].toString() : '',
    '{Due Date}': obj.dueDate
  };

  let folder = DriveApp.getFolderById('1vHpIls-Ccg9IKs6hj-dy7l37wurRwyr4');
  let copy = DriveApp.getFileById('1TtsMqba_TXuLEeieVf0hlr3WEDvSbrD87CwBLsXSwBQ').makeCopy(
    'إعلام عودة, ' + vacRow[1] + ', ' + obj.code + ', ' + obj.dueDate, folder
  );
  let doc = DocumentApp.openById(copy.getId());
  let body = doc.getBody();
  for (let label in replacements) {
    body.replaceText(label, replacements[label]);
  }
  doc.saveAndClose();
  let pdfFile = folder.createFile(copy.getAs('application/pdf'));
  copy.setTrashed(true);

  sheet.getRange(lastRow + 1, 56).setValue(pdfFile.getUrl()); // col BD
  return pdfFile.getId();
}

function formatDate(dateValue, format = 'DD/MM/YYYY') {
  if (!dateValue) return '';
  
  let date;
  
  if (typeof dateValue === 'string') {
    if (dateValue.includes('/') || dateValue.includes('-')) {
      date = parseDateString(dateValue);
    } else {
      date = new Date(dateValue);
    }
  } else if (dateValue instanceof Date) {
    date = dateValue;
  } else {
    date = new Date(dateValue);
  }
  
  if (isNaN(date.getTime())) {
    return dateValue.toString();
  }
  
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  const shortYear = String(year).slice(-2);
  
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
                      'July', 'August', 'September', 'October', 'November', 'December'];
  const monthShortNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                           'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  
  const monthName = monthNames[date.getMonth()];
  const monthShort = monthShortNames[date.getMonth()];
  
  switch (format) {
    case 'DD/MM/YYYY':
      return `${day}/${month}/${year}`;
    case 'DD-MM-YYYY':
      return `${day}-${month}-${year}`;
    case 'DD/MM/YY':
      return `${day}/${month}/${shortYear}`;
    case 'DD-MM-YY':
      return `${day}-${month}-${shortYear}`;
    case 'YYYY-MM-DD':
      return `${year}-${month}-${day}`;
    case 'YYYY/MM/DD':
      return `${year}/${month}/${day}`;
    case 'MMM DD, YYYY':
      return `${monthShort} ${day}, ${year}`;
    case 'MMMM DD, YYYY':
      return `${monthName} ${day}, ${year}`;
    case 'DD MMMM YYYY':
      return `${day} ${monthName} ${year}`;
    case 'DD MMM YYYY':
      return `${day} ${monthShort} ${year}`;
    default:
      return `${day}/${month}/${year}`;
  }
}
 
/**
 * Parse date strings in various formats
 */
function parseDateString(dateString) {
  dateString = dateString.trim();
  let date;
  
  if (/^\d{1,2}[\/-]\d{1,2}[\/-]\d{4}$/.test(dateString)) {
    const parts = dateString.split(/[\/-]/);
    const day = parseInt(parts[0]);
    const month = parseInt(parts[1]);
    const year = parseInt(parts[2]);
    date = new Date(year, month - 1, day);
  }
  else if (/^\d{1,2}[\/-]\d{1,2}[\/-]\d{2}$/.test(dateString)) {
    const parts = dateString.split(/[\/-]/);
    const day = parseInt(parts[0]);
    const month = parseInt(parts[1]);
    let year = parseInt(parts[2]);
    year = year < 50 ? 2000 + year : 1900 + year;
    date = new Date(year, month - 1, day);
  }
  else if (/^\d{4}[\/-]\d{1,2}[\/-]\d{1,2}$/.test(dateString)) {
    const parts = dateString.split(/[\/-]/);
    const year = parseInt(parts[0]);
    const month = parseInt(parts[1]);
    const day = parseInt(parts[2]);
    date = new Date(year, month - 1, day);
  }
  else if (/^\d{1,2}\s+[A-Za-z]+\s+\d{4}$/.test(dateString)) {
    date = new Date(dateString);
  }
  else {
    date = new Date(dateString);
  }
  
  return date;
}

function saveData4(obj){
  let sheet = ss.getSheetByName('DailyDutyChange');  
  sheet.appendRow([
    new Date(),obj.name4,obj.id4,obj.centers4,obj.fromDate4,obj.to4,obj.nameOfColleague
  ])

  //add send email function start from here
  let emailSettings = getEmailSettings();
  let body =
        "<body>" +
          ""
          + "<br />" + 'DAILY DUTY CHANGE '
          // + "<br />" + "You have a new message from "+objData.input1          
          + "<br />"
          +'<table class="mb-4 ">'

          +'<tr>'
          +'<td width="135" VALIGN=TOP>Name</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+ obj.name4 +'</td>'

          +'</tr>'
          +'<tr>'
          +'<td width="135" VALIGN=TOP>ID</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+obj.id4+'</td>'

          +'</tr>'
          +'<tr>'
          +'<td>Centers</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.centers4+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>From Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.fromDate4+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>To</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.to4+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Name of Colleague</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.nameOfColleague+'</td>'                 
          +'</tr>'
         
          // +'<tr>'
          // +'<td style="font-weight: bold" >Output Google Sheets</td>'
          // +'<td>:</td>'
          // +'<td id="studentNumber"><a target="_blank" href='+url+'>Click here</a></td>'                  
          // +'</tr>'

          +'</table>'      
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
                      emailSettings.targetEmail,
                      // objData.input2,
                      emailSettings.subjectEmail,
                      "",
                      {htmlBody: body, name: emailSettings.senderName}
                    );
  } catch (e) {
    Logger.log('saveData4: email send failed: ' + e.toString());
  }
//add send email function end here

  return true;
};

function saveData5(obj){
  let emailSettings = getEmailSettings(); // before the write (see saveData)
  var saved = saveOnce_('WeekendDutyChange', [new Date(),obj.name5,obj.id5,obj.centers5,obj.date5,obj.nameOfColleague5,obj.otherColleague,obj.date5b]);
  if (saved !== true) return saved;

  //add send email function start from here
  let body =
        "<body>" +
          ""
          + "<br />" + 'WEEKEND DUTY CHANGE '
          // + "<br />" + "You have a new message from "+objData.input1          
          + "<br />"
          +'<table class="mb-4 ">'

          +'<tr>'
          +'<td width="135" VALIGN=TOP>Name</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+ obj.name5 +'</td>'

          +'</tr>'
          +'<tr>'
          +'<td width="135" VALIGN=TOP>ID</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+obj.id5+'</td>'

          +'</tr>'
          +'<tr>'
          +'<td>Centers</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.centers5+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.date5+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Name of Colleague</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.nameOfColleague5+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Other Colleague Center</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.otherColleague+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.date5b+'</td>'                 
          +'</tr>'

          // +'<tr>'
          // +'<td style="font-weight: bold" >Output Google Sheets</td>'
          // +'<td>:</td>'
          // +'<td id="studentNumber"><a target="_blank" href='+url+'>Click here</a></td>'                  
          // +'</tr>'

          +'</table>'        
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
                      emailSettings.targetEmail,
                      // objData.input2,
                      emailSettings.subjectEmail,
                      "",
                      {htmlBody: body, name: emailSettings.senderName}
                    );
  } catch (e) {
    Logger.log('saveData5: email send failed: ' + e.toString());
  }
//add send email function end here

  return true;
};

function saveData6(obj){
  let sheet = ss.getSheetByName('Cancellation');  
  sheet.appendRow([
    new Date(),obj.name6,obj.id6,obj.centers6,obj.cancellationOf,obj.date6
  ])

  //add send email function start from here
  let emailSettings = getEmailSettings();
  let body =
        "<body>" +
          ""
          + "<br />" + 'CANCELLATION '
          // + "<br />" + "You have a new message from "+objData.input1          
          + "<br />"
          +'<table class="mb-4 ">'

          +'<tr>'
          +'<td width="135" VALIGN=TOP>Name</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+ obj.name6 +'</td>'

          +'</tr>'
          +'<tr>'
          +'<td width="135" VALIGN=TOP>ID</td>'
          +'<td width="20" VALIGN=TOP>:</td>'
          +'<td id="id">'+obj.id6+'</td>'

          +'</tr>'
          +'<tr>'
          +'<td>Centers</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.centers6+'</td>'                 
          +'</tr>'

          +'</tr>'
          +'<tr>'
          +'<td>Cancellation of</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.cancellationOf+'</td>'                 
          +'</tr>'
          +'</tr>'

          +'<tr>'
          +'<td>Date</td>'
          +'<td>:</td>'
          +'<td id="id">'+obj.date6+'</td>'                 
          +'</tr>'

          +'</table>'        
          + "<br /><br />" + '<i>Regards,</i>'
          + "<br />" + 'ADS Automation System' +                              
        "</body>";               
     
  try {
    MailApp.sendEmail(
                      emailSettings.targetEmail,
                      // objData.input2,
                      emailSettings.subjectEmail,
                      "",
                      {htmlBody: body, name: emailSettings.senderName}
                    );
  } catch (e) {
    Logger.log('saveData6: email send failed: ' + e.toString());
  }
//add send email function end here

  return true;
};

function getOptionsData(){
  var sheetName = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Set Dropdown");
  var data = sheetName.getRange(2, 1, sheetName.getLastRow()-1, sheetName.getLastColumn()).getValues();
  return data;
}

// Reads "Set Dropdown" ONCE and derives all 4 option lists from it, instead of the
// previous 4 separate top-level getOptionsData() calls (4x the sheet reads, and run
// on every script execution instead of only when doGet renders the page).
function getAllDropdownOptions(){
  var data = getOptionsData();
  var toOptions = function(colIndex){
    return data.filter(function(d){ return d[colIndex] !== ""; })
               .map(function(d){ return '<option>' + d[colIndex] + '</option>'; }).join("");
  };
  return {
    centerOptions: toOptions(0),
    doctorNameOptions: toOptions(1),
    weekendCentersOptions: toOptions(2),
    cancellationOfOptions: toOptions(3)
  };
}

//Additional function to send email
// Remaining mail quota -> Quota!C1. Since 2026-12-03 an hourly trigger does this (installQuotaTrigger) instead of
// every submit, which saved the user ~1.2-1.6 s per request; Quota!C1 can lag by up to an hour.
function updateMailQuota(e) { requireAdmin_(e); return infoDailyQuota(); }
// Run ONCE from the editor: (re)creates the hourly trigger and writes the quota now.
function installQuotaTrigger() {
  requireAdmin_();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'updateMailQuota') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('updateMailQuota').timeBased().everyHours(1).create();
  infoDailyQuota();
  var msg = 'Quota trigger installed: updateMailQuota runs hourly; Quota!C1 written now.';
  Logger.log(msg);
  return msg;
}
function infoDailyQuota(){
  let quota = MailApp.getRemainingDailyQuota();
  ss.getSheetByName('Quota').getRange('C1').setValue(quota);
  return true;
}

function getApprovalProgress(id) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('CombinedApprovalsF');
  var data = sheet.getDataRange().getDisplayValues();
  var result = [];

  for (var i = 1; i < data.length; i++) {
    if (data[i][1] === id) {
      result.push(data[i]);
    }
  }
  return JSON.stringify(result);
};

// Function Weekend Duty Approval Request START here
function checkApprovalInformation(searchText){
  let sheetName = ss.getSheetByName('WeekendDutyChangeApprovalsF');
  let data = sheetName.getRange(2, 1, sheetName.getLastRow()-1, sheetName.getLastColumn()).getValues();

  //In this code below d[4] == "" mean we filter the data row in sheet WeekendDutyChangeApprovalsF if column 4 which is Status user 2 approval is blank. So we only bring the row that not approved yet for the current user login
  //In this code below .map(d => d[3]) mean from the filtered data row, we only take one column which is column 4 (index 3), which is "Approval Reports".
  let nameInDatabase = data.filter(d => d[5] == "").map(d => d[4]);
  // searchText = "Abdulrahman Almaraqi";

let index = nameInDatabase.findIndex(element => {

  //This code below is use to get text after text "with: "
  //in column 4 which is "Approval Reports", we try to find each text that included text "with: "
  let withIndex = element.indexOf("with : ");

  //if (withIndex !== -1) { mean we only process text that have "with: " in it (column 4).
  if (withIndex !== -1) {
    /*
  withIndex is the index position of the text "with: " in the element variable.
  + 6 is added to the starting position after the "with: " character. Since the length of the text "with: " is 5 characters, plus 1 space character after it, we add 6 to start from the character after the space.
  So, textAfterWith is a chunk of text starting from the character after "with: ". For example, if the element is "Abdulrahman Almaraqi in Adan Specialty PM on 27/02/2023, wants to change Weekend Duty with : Abdallah Alrowaih in Adan Specialty AM on 27/02/2023", then the textAfterWith will be "Abdallah Alrowaih in Adan Specialty AM on 02/27/2023". This final text then we will use as an element to match with the name of current login user.
  */
    let textAfterWith = element.slice(withIndex + 6);
    // Checks if searchText is found after "with: "
    return textAfterWith.includes(searchText);
  }
  return false;
});
  
  /*This code below if (index !== -1) { is related to the "index" variable above, which is after the final text tries to match with the name of the current logged in user. If it matches, then produces an index number of 0 or 1 or 2 or so on, and if it doesn't match it will produce the number -1.
  */
  if (index !== -1) {
    console.log(`Text '${searchText}' found in index-${index}`);
    console.log(nameInDatabase[index]);
    return [nameInDatabase[index],index]
  } else {
    console.log(`Text '${searchText}' not found in array.`);
    return false;
  }
}

function approvedApproval(name){
  let sheetName = ss.getSheetByName('WeekendDutyChange');
  let data = sheetName.getRange(2, 1, sheetName.getLastRow()-1, sheetName.getLastColumn()).getValues();

  /*(d[6] + d[10]).toLowerCase() mean we try to combine column 7 (index 6) which is "Name of Colleague" and column 11 (index 10) which is "Status user 2 approval", so the final combination result will be like this for example "Abdulrahman AlmaraqiApproved" (if user has approved) and only it name like "Abdallah Alamer" (if not approved yet). And we will use this final combination to matched with current login user name
  */
  let nameInDatabase = data.map(d => (d[5] + d[10]).toLowerCase());
  let nameIdx = nameInDatabase.indexOf(name.toLowerCase())

  /*pareseInt in JavaScript is used to convert text or string to number.
  nameIdx is a result that come from previous process that we get from matched current login user with combination of Name Of Colleague with Status user 2 aproval.
  We add +2 is because even if user match with first data row, it will only give us index 0, buy since the data start it from second row, then we have to add it with 2 so the data form code.gs will replaced/updated data start at least from column 2.
  11 mean the column that we want to updated is column 11 which is "Status user 2 approval".
  */ 
  sheetName.getRange(parseInt(nameIdx)+2,11).setValue('Approved by Colleague');
};

function approvedApprovalNo(name){
  let sheetName = ss.getSheetByName('WeekendDutyChange');
  let data = sheetName.getRange(2, 1, sheetName.getLastRow()-1, sheetName.getLastColumn()).getValues();

  /*(d[6] + d[10]).toLowerCase() mean we try to combine column 7 (index 6) which is "Name of Colleague" and column 11 (index 10) which is "Status user 2 approval", so the final combination result will be like this for example "Abdulrahman AlmaraqiApproved" (if user has approved) and only it name like "Abdallah Alamer" (if not approved yet). And we will use this final combination to matched with current login user name
  */
  let nameInDatabase = data.map(d => (d[5] + d[10]).toLowerCase());
  let nameIdx = nameInDatabase.indexOf(name.toLowerCase())

  /*pareseInt in JavaScript is used to convert text or string to number.
  nameIdx is a result that come from previous process that we get from matched current login user with combination of Name Of Colleague with Status user 2 aproval.
  We add +2 is because even if user match with first data row, it will only give us index 0, buy since the data start it from second row, then we have to add it with 2 so the data form code.gs will replaced/updated data start at least from column 2.
  11 mean the column that we want to updated is column 11 which is "Status user 2 approval".
  */
  sheetName.getRange(parseInt(nameIdx)+2,11).setValue('Not Approved by Colleague');
}
// Function Weekend Duty Approval Request END here

function getMonthNameAndYear() {
  var now = new Date();
  var monthName = Utilities.formatDate(now, "GMT", "MMMM");
  var year = Utilities.formatDate(now, "GMT", "yyyy");
  return monthName + " " + year;
};


//Function for tick table Start

/* PROCESS FORM */
function getTableData(objInput){
    var sheet = ss.getSheetByName(objInput.input1);
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return [];

    if(objInput.input1 == "Permission"){
      // Bounded to lastRow instead of open-ended 'A2:P', which used to read down to the
      // sheet's full row count regardless of how many rows actually contain data.
      var data = sheet.getRange(2, 1, lastRow - 1, 16).getDisplayValues().filter(d => d[0] !== "").map(d => [d[0],d[1],d[2],d[3],d[4],d[5],d[6],d[7],d[8],d[9],d[15]]);

      //use function filterDuplicateRows(dt) to make dataFiltered to be unique
      // let dataFiltered = filterDuplicateRows(data.filter(d => d[3] == dataPharmacy[idx]))
      let dataFiltered = filterDuplicateRows(data.filter(d => d[2] == objInput.input2))
      return dataFiltered.reverse(); //use reverse() method to sort the data from newest to oldest
    }else if(objInput.input1 == "SickLeave"){
      var data = sheet.getRange(2, 1, lastRow - 1, 16).getDisplayValues().filter(d => d[0] !== "").map(d => [d[0],d[1],d[2],d[3],d[4],d[5],d[6],d[7],d[8],d[9],d[10],d[15]]);

      //use function filterDuplicateRows(dt) to make dataFiltered to be unique
      // let dataFiltered = filterDuplicateRows(data.filter(d => d[3] == dataPharmacy[idx]))
      let dataFiltered = filterDuplicateRows(data.filter(d => d[2] == objInput.input2))
      return dataFiltered.reverse(); //use reverse() method to sort the data from newest to oldest
    }else if(objInput.input1 == "Vacation"){
      var data = sheet.getRange(2, 1, lastRow - 1, 21).getDisplayValues().filter(d => d[0] !== "").map(d => [d[0],d[1],d[2],d[3],d[4],d[5],d[6],d[7],d[8],d[9],d[10],d[11],d[12],d[20]]);

      //use function filterDuplicateRows(dt) to make dataFiltered to be unique
      // let dataFiltered = filterDuplicateRows(data.filter(d => d[3] == dataPharmacy[idx]))
      let dataFiltered = filterDuplicateRows(data.filter(d => d[2] == objInput.input2))
      return dataFiltered.reverse(); //use reverse() method to sort the data from newest to oldest
    }

};

function filterDuplicateRows(dt) {
  
  // Retrieve data from parameters
  var data = dt;//sheet.getDataRange().getValues();
  
  // Initialize an array to store unique rows
  var uniqueRows = [];
  
  // Initialize the object to track unique combinations of the second and ninth columns
  var uniqueCombination = {};
  
  // Iterate through each row of data
  for (var i = 0; i < data.length; i++) {
    var currentRow = data[i];
    
    // Create unique keys from the second and sixth columns
    var key = currentRow[1] + '|' + currentRow[2] + '|' + currentRow[3] + '|' + currentRow[4] + '|' + currentRow[5] + '|' + currentRow[6];
    
    // Checks whether the key already exists in the uniqueCombination object
    if (!uniqueCombination[key]) {
      // Otherwise, adds the row to the array uniqueRows
      uniqueRows.push(currentRow);
      
      // Set the value true for the key in the object uniqueCombination
      uniqueCombination[key] = true;
    }
  }
  
  return uniqueRows;
}

// Reads only column A (the ID column) of a sheet instead of the whole sheet, just to
// find the row position of a given value. Returns [] for an empty/1-row sheet.
function getColumnAValues(sheet){
  var lastRow = sheet.getLastRow();
  if (lastRow < 1) return [];
  return sheet.getRange(1, 1, lastRow, 1).getDisplayValues().map(function(r){ return r[0]; });
}

// ===== Cancellation ticks =====
// The page sends want = 'cancel' or 'undo' (from the row's current flag), so a re-send after a dropped
// connection changes nothing instead of flipping the cancellation back. All three run under the lock,
// so two ticks at the same moment can't both add a row. A call without want (old page) still toggles.
function locked_(fn, args) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn.apply(null, args); } finally { lock.releaseLock(); }
}
function setStatus() { return locked_(setStatus_, arguments); }
function setStatus2() { return locked_(setStatus2_, arguments); }
function setStatus3() { return locked_(setStatus3_, arguments); }

function setStatus_(category, id, value1, value2, value3, value4, value5, value6, value7, value8, value9, value10, want) {
  let sheetName = category == "Permission" ? "Cancellation Permission" :
                  category == "SickLeave" ? "Cancellation SickLeave" :
                  "CancellationVacation";

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  var index = getColumnAValues(sheet); // only reads column A, not the whole sheet
  var position = index.indexOf(value1); // Find the position of value1 in that column
  if (want === 'cancel' && position > -1) return "Data Submitted"; // already cancelled: nothing to add
  if (want === 'undo' && position == -1) return "Data Deleted";    // already undone: nothing to delete

  if (position == -1) {
    // If not found, add a new row
    sheet.appendRow([value1, value2, value3, value4, value5, value6, value7, value8, value9, value10]);

    //function to set status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // set status "Submitted" in col P (16)
      sheet2.getRange(position2+1,16).setValue("Submitted")
    }
    //function to set status "Submitted" in current tab end here

    return "Data Submitted";

  } else {
    // If found, delete the corresponding row
    sheet.deleteRow(position + 1); // Add 1 because array index starts at 0, but spreadsheet row index starts at 1

    //function to delete status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // clear status "Submitted" in col P (16)
      sheet2.getRange(position2+1,16).clear();
    }
    //function to set status "Submitted" in current tab end here

    return "Data Deleted";
  };

};

function setStatus2_(category, id, value1, value2, value3, value4, value5, value6, value7, value8, value9, value10, value11, want) {
  let sheetName = category == "Permission" ? "Cancellation Permission" :
                  category == "SickLeave" ? "Cancellation SickLeave" :
                  "CancellationVacation";

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  var index = getColumnAValues(sheet); // only reads column A, not the whole sheet
  var position = index.indexOf(value1); // Find the position of value1 in that column
  if (want === 'cancel' && position > -1) return "Data Submitted"; // already cancelled: nothing to add
  if (want === 'undo' && position == -1) return "Data Deleted";    // already undone: nothing to delete

  if (position == -1) {
    // If not found, add a new row
    sheet.appendRow([value1, value2, value3, value4, value5, value6, value7, value8, value9, value10, value11]);

    //function to set status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // set status "Submitted" in col P (16)
      sheet2.getRange(position2+1,16).setValue("Submitted")
    }
    //function to set status "Submitted" in current tab end here

    return "Data Submitted";
  } else {
    // If found, delete the corresponding row
    sheet.deleteRow(position + 1); // Add 1 because array index starts at 0, but spreadsheet row index starts at 1

    //function to delete status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // clear status "Submitted" in col P (16)
      sheet2.getRange(position2+1,16).clear();
    }
    //function to set status "Submitted" in current tab end here

    return "Data Deleted";
  };
};

function setStatus3_(category, id, value1, value2, value3, value4, value5, value6, value7, value8, value9, value10, value11, value12, value13, want) {
  let sheetName = category == "Permission" ? "Cancellation Permission" :
                  category == "SickLeave" ? "Cancellation SickLeave" :
                  "CancellationVacation";

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  var index = getColumnAValues(sheet); // only reads column A, not the whole sheet
  var position = index.indexOf(value1); // Find the position of value1 in that column
  if (want === 'cancel' && position > -1) return "Data Submitted"; // already cancelled: nothing to add
  if (want === 'undo' && position == -1) return "Data Deleted";    // already undone: nothing to delete

  if (position == -1) {
    // If not found, add a new row
    sheet.appendRow([value1, value2, value3, value4, value5, value6, value7, value8, value9, value10, value11, value12, value13]);

    //function to set status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // set status "Submitted" in col U (21) - Vacation sheet's status column, unlike
      // setStatus/setStatus2 which use col P (16) for Permission/SickLeave.
      sheet2.getRange(position2+1,21).setValue("Submitted")
    }
    //function to set status "Submitted" in current tab end here

    return "Data Submitted";
  } else {
    // If found, delete the corresponding row
    sheet.deleteRow(position + 1); // Add 1 because array index starts at 0, but spreadsheet row index starts at 1

    //function to delete status "Submitted" in current tab start here
    var sheet2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(category);
    var index2 = getColumnAValues(sheet2);
    var position2 = index2.indexOf(value1); // Find the position of value1 in that column
    if (position2 > -1) {
      // clear status "Submitted" in col U (21)
      sheet2.getRange(position2+1,21).clear();
    }
    //function to set status "Submitted" in current tab end here

    return "Data Deleted";
  };
}

//Function for tick table End

function test(){
  let category = "Permission"
  let sheetName = category == "Permission" ? "Cancellation Permission" : category == "SickLeave" ? "Cancellation SickLeave" : "Cancellation Vacation";
  console.log(sheetName)
}

function syncDataFast() {
  const destSS = SpreadsheetApp.getActiveSpreadsheet();

  // 1. CONFIGURATION: List your sources and destinations here
  const syncJobs = [
    {
      sourceId: "1OWT7kh-yUzO_gn9qLmTjdOYZ9DKUDf3-HiyFwSFpTFE", // أسماء الاطباء
      sourceTab: "DocName", 
      sourceRange: "A1:Q", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 1
    },
    {
      sourceId: "19gscNMJ-Rubq3UQAmefDdsQ0maUJqi6jlsH-9EtugLE", // Teamleader
      sourceTab: "Registration", 
      sourceRange: "A1:H", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 19 // This puts it in Column N
    },
    {
      sourceId: "1rGV4lH5ZzUx4WcsTZPBIuVOkaJi32krRFrUg8k_EMl8", // Khafarat Normal
      sourceTab: "StatusTrnsf", 
      sourceRange: "A1:Y", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 28 // This puts it in Column W
    },
    {
      sourceId: "1rGV4lH5ZzUx4WcsTZPBIuVOkaJi32krRFrUg8k_EMl8", // Khafarat Adan Hospital
      sourceTab: "StatusTrnsf", 
      sourceRange: "AA1:AY",  
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 54 // This puts it in Column AW
    },
    {
      sourceId: "1-FwwEOhTJQmlLm6_-T1KpIGJepsGBshN1biAXMUatFI", // Centers
      sourceTab: "CentersName", 
      sourceRange: "A1:A", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 80 // This puts it in Column BW
    },
    {
      sourceId: "1rGV4lH5ZzUx4WcsTZPBIuVOkaJi32krRFrUg8k_EMl8",   // WeekendDuty Change  M:N Exicutions
      sourceTab: "WeekendDutyChange", 
      sourceRange: "M1:N", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 82 // This puts it in Column BY
    },
    {
      sourceId: "1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU",   // Upload SickLeave  A:F Exicutions
      sourceTab: "UploadedData", 
      sourceRange: "A1:F", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 85 // This puts it in Column CG
    },
    {
      sourceId: "1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU",   // Upload SickLeave  A:F Exicutions
      sourceTab: "UploadedVacations", 
      sourceRange: "A1:F", 
      destTab: "ImportRanges", 
      destRow: 1, 
      destCol: 92 // This puts it in Column CN
    },
    {
      sourceId: "1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU",   // Upload اقرارعودة  A:F Exicutions
      sourceTab: "UploadedEqrarawdah",
      sourceRange: "A1:F",
      destTab: "ImportRanges",
      destRow: 1,
      destCol: 99 // This puts it in Column CU
    }
  ];

  // 2. EXECUTION: Loop through each job defined above
  syncJobs.forEach(function(job) {
    try {
      // Connect to Source
      const sourceSS = SpreadsheetApp.openById(job.sourceId);
      const sourceSheet = sourceSS.getSheetByName(job.sourceTab);
      const data = sourceSheet.getRange(job.sourceRange).getValues();

      // Connect to Destination
      const destSheet = destSS.getSheetByName(job.destTab);

      // Cover the old area too, so leftover rows are blanked if the new pull is smaller.
      const width = data[0].length;
      const height = Math.max(data.length, destSheet.getLastRow() || 1);
      const target = destSheet.getRange(job.destRow, job.destCol, height, width);
      const next = data.concat(Array.from({ length: height - data.length }, () => new Array(width).fill('')));

      // Writing unchanged data still makes Sheets recalculate every formula that reads
      // ImportRanges (slowing the whole site), so only write when something changed.
      if (sameGrid_(target.getValues(), next)) {
        console.log(`Unchanged: ${job.sourceTab} (no write)`);
        return;
      }
      target.setValues(next); // one write replaces the old clear + paste

      console.log(`Success: ${job.sourceTab} synced to ${job.destTab}`);
      
    } catch (e) {
      console.log(`Error syncing ${job.sourceTab}: ${e.message}`);
    }
  });

  console.log("Global Sync Finished: " + new Date());
}

// True when two equally sized value grids hold the same values (Dates compared by time).
function sameGrid_(a, b) {
  if (a.length !== b.length) return false;
  for (var r = 0; r < a.length; r++) {
    for (var c = 0; c < a[r].length; c++) {
      var x = a[r][c], y = b[r][c];
      if (x instanceof Date) x = x.getTime();
      if (y instanceof Date) y = y.getTime();
      if (x !== y) return false;
    }
  }
  return true;
}

// //Function to check and display Vacations PDF
// function getVacationsPdf(userId) {
//   var sheet = ss.getSheetByName('Vacation');
//   var lastRow = sheet.getLastRow();

//   if (lastRow < 2) return [];

//   // Get columns C (index 2), K (index 10), M (index 12), BD (index 55)
//   var dataC = sheet.getRange(2, 3, lastRow - 1, 1).getValues();  // Column C - ID
//   var dataK = sheet.getRange(2, 11, lastRow - 1, 1).getValues(); // Column K - Request details
//   var dataM = sheet.getRange(2, 13, lastRow - 1, 1).getValues(); // Column M - Approval status
//   var dataBD = sheet.getRange(2, 56, lastRow - 1, 1).getValues(); // Column BD - PDF URL

//   var result = [];

//   for (var i = 0; i < dataC.length; i++) {
//     var rowId = dataC[i][0] ? dataC[i][0].toString().trim() : '';
//     var approvalStatus = dataM[i][0] ? dataM[i][0].toString().trim() : '';
//     var colK = dataK[i][0] ? dataK[i][0].toString().trim() : '';
//     var pdfUrl = dataBD[i][0] ? dataBD[i][0].toString().trim() : '';

//     // Match user ID and check approval status
//     if (rowId === userId.toString().trim() && approvalStatus === 'Approved by Admin' && pdfUrl !== '') {
//       result.push({
//         colK: colK,
//         pdfUrl: pdfUrl
//       });
//     }
//   }

//   return result;
// }
// Vacation PDFs plus إعلام عودة PDFs (EqrarAwdah copies Vacation's K-X, so col K lines up).
function getVacationsPdf(userId) {
  var result = collectApprovedPdfs('Vacation', 'Vacations PDF', userId, 13, 'Approved by Admin')
    .concat(collectApprovedPdfs('EqrarAwdah', 'إعلام عودة PDF', userId, 25, 'Approved3'));
  result.sort(function(a, b) {
    return b.timestamp - a.timestamp;
  });
  return result;
}

// statusCol/approvedValue: Vacation uses M = 'Approved by Admin', EqrarAwdah uses Y = 'Approved3'.
function collectApprovedPdfs(sheetName, label, userId, statusCol, approvedValue) {
  var sheet = ss.getSheetByName(sheetName);
  var lastRow = sheet.getLastRow();

  if (lastRow < 2) return [];

  var dataA = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  var dataC = sheet.getRange(2, 3, lastRow - 1, 1).getValues();
  var dataK = sheet.getRange(2, 11, lastRow - 1, 1).getValues();
  var dataStatus = sheet.getRange(2, statusCol, lastRow - 1, 1).getValues();
  var dataBD = sheet.getRange(2, 56, lastRow - 1, 1).getValues();

  var result = [];

  for (var i = 0; i < dataC.length; i++) {
    var rowId = dataC[i][0] ? dataC[i][0].toString().trim() : '';
    var approvalStatus = dataStatus[i][0] ? dataStatus[i][0].toString().trim() : '';
    var colK = dataK[i][0] ? dataK[i][0].toString().trim() : '';
    var pdfUrl = dataBD[i][0] ? dataBD[i][0].toString().trim() : '';
    var timestamp = dataA[i][0] ? new Date(dataA[i][0]) : new Date(0);

    // DEBUG: log all lines whose IDs match
    if (rowId === userId.toString().trim()) {
      console.log('Row ' + (i+2) + ' | ID: ' + rowId + ' | approvalStatus: [' + approvalStatus + '] | pdfUrl: ' + pdfUrl);
    }

    if (rowId === userId.toString().trim() && approvalStatus === approvedValue && pdfUrl !== '') {
      result.push({
        timestamp: timestamp.getTime(),
        colK: colK,
        pdfUrl: pdfUrl,
        label: label
      });
    }
  }

  return result;
}

// Returns this user's sick leave summaries from SickLeave!AA2:AA (col C = ID), for the
// "Upload your Sickleave PDF" dropdown.
function getSickLeaveSummaries(userId) {
  var sheet = ss.getSheetByName('SickLeave');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var dataC = sheet.getRange(2, 3, lastRow - 1, 1).getValues();   // ID
  var dataI = sheet.getRange(2, 9, lastRow - 1, 1).getValues();   // Code (col I)
  var dataAA = sheet.getRange(2, 27, lastRow - 1, 1).getValues(); // Summary (col AA)

  var result = [];
  for (var i = 0; i < dataC.length; i++) {
    var rowId = dataC[i][0] ? dataC[i][0].toString().trim() : '';
    var summary = dataAA[i][0] ? dataAA[i][0].toString().trim() : '';
    var code = dataI[i][0] ? dataI[i][0].toString().trim() : '';
    if (rowId === userId.toString().trim() && summary !== '') {
      result.push({summary: summary, code: code});
    }
  }
  return result;
}

// Uploads a sick leave PDF to Drive and logs it to the external "UploadedData" sheet,
// same cross-spreadsheet pattern as the chatbot's logChatToExternalSheet().
//
// Re-uploading with a code already present in destSheet's Code column (E) overwrites
// that row instead of appending a duplicate.
var MIN_PDF_BYTES = 1024;        // 1 KB floor
var MAX_PDF_BYTES = 500 * 1024;  // 500 KB cap

function assertValidPdfBytes(bytes) {
  if (bytes.length < MIN_PDF_BYTES || bytes.length > MAX_PDF_BYTES) {
    throw new Error('PDF must be between 1KB and 500KB.');
  }
  var header = '';
  for (var i = 0; i < 5; i++) {
    header += String.fromCharCode(bytes[i] & 0xFF);
  }
  if (header !== '%PDF-') {
    throw new Error('File is not a valid PDF.');
  }
}

// ===== Smart PDF upload (2026-12-09; spec docs/superpowers/specs/2026-12-09-smart-pdf-upload-design.md) =====
// The page recognises the template (QR project's parsers) and sends its key + the Civil ID it read.
// The server re-checks both and names the file itself: "<Type>, <Name>, <DD-MM-YYYY>, <Code>.pdf".
var UPLOAD_KEYS_ = { sick: ['sickLeave1', 'sickLeave2'], vacation: ['vacation', 'vacationArda'], eqrarawdah: ['eqrarAwdah'] };
// Refuses (nothing saved) if the template doesn't fit the category or the Civil ID isn't the user's (Data col Q).
function assertUploadForm_(category, key, civilId, id) {
  if ((UPLOAD_KEYS_[category] || []).indexOf(String(key)) < 0) throw new Error('UPLOAD_REFUSED: This PDF does not match the chosen upload type.');
  var row = getData(String(id));
  var mine = row ? String(row[16] == null ? '' : row[16]).trim() : '';
  if (!mine || String(civilId == null ? '' : civilId).trim() !== mine) throw new Error('UPLOAD_REFUSED: This form does not belong to your Civil ID.');
}
// Strict (user's choice 2026-12-10): an عرضي vacation needs template 5 (نموذج طلب إجازة عارضة, key vacationArda);
// every other vacation needs template 3 (the normal vacation form).
function assertVacationKind_(key, code, id) {
  var v = findVacationRow_(code, id);
  var arda = !!v && String(v[4]).trim() === 'Vacation (عرضي)';
  if (arda && key !== 'vacationArda') throw new Error('UPLOAD_REFUSED: The chosen vacation is عرضي: please upload the عارضة form (نموذج طلب إجازة عارضة).');
  if (!arda && key === 'vacationArda') throw new Error('UPLOAD_REFUSED: This is an عارضة (عرضي) form, but the chosen vacation is not عرضي.');
}
// A date cell or text as DD-MM-YYYY
function ddmmyyyy_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, ss.getSpreadsheetTimeZone(), 'dd-MM-yyyy');
  var t = String(v == null ? '' : v).trim(), m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return m[3] + '-' + m[2] + '-' + m[1];
  m = /^(\d{2})[\/-](\d{2})[\/-](\d{4})/.exec(t);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : t;
}
// The LAST row of a tab whose code column holds this code and whose col C is this ID (TextFinder, no full read)
function latestRowByCode_(sheetName, codeCol, code, id) {
  var sh = ss.getSheetByName(sheetName), n = sh.getLastRow() - 1, w = sh.getLastColumn();
  if (n < 1 || !String(code).trim()) return null;
  var hits = sh.getRange(2, codeCol, n, 1).createTextFinder(String(code).trim()).matchEntireCell(true).findAll();
  for (var i = hits.length - 1; i >= 0; i--) {
    var r = sh.getRange(hits[i].getRow(), 1, 1, w).getValues()[0];
    if (String(r[codeCol - 1]).trim() === String(code).trim() && String(r[2]).trim() === String(id).trim()) return r;
  }
  return null;
}
// "<Type>, <Name>, <DD-MM-YYYY>, <Code>.pdf" with the leave's own date (user's choice 2026-12-09)
function uploadName_(category, key, code, id, name) {
  var type, date = '';
  if (category === 'sick') {
    type = key === 'sickLeave1' ? 'SickleaveSahel' : 'Sickleave';
    var s = latestRowByCode_('SickLeave', 9, code, id); if (s) date = s[4];            // col E date, col I code
  } else if (category === 'vacation') {
    var v = findVacationRow_(code, id);
    type = v && String(v[4]).trim() === 'Vacation (عرضي)' ? 'عرضي' : 'Vacation';        // col E type
    if (v) date = v[5];                                                                // col F from-date
  } else {
    type = 'إعلام عودة';
    var e = latestRowByCode_('EqrarAwdah', 10, code, id);                              // col J code
    if (e) date = e[8];                                                                // col I due date
    else { var v2 = findVacationRow_(code, id); if (v2) date = v2[6]; }                // else vacation to-date
  }
  return [type, name, ddmmyyyy_(date), String(code).trim()].join(', ') + '.pdf';
}

function upsertUploadRow(destSheet, code, rowValues) {
  var lastRow = destSheet.getLastRow();
  if (lastRow >= 2) {
    var codes = destSheet.getRange(2, 5, lastRow - 1, 1).getValues(); // Code column
    for (var i = 0; i < codes.length; i++) {
      if (codes[i][0] && codes[i][0].toString().trim() === code.toString().trim()) {
        destSheet.getRange(i + 2, 1, 1, rowValues.length).setValues([rowValues]);
        return;
      }
    }
  }
  destSheet.appendRow(rowValues);
}

function uploadSickLeavePdf(base64Data, fileName, name, id, summary, code, key, civilId) {
  assertUploadForm_('sick', key, civilId, id); // template fits the category + Civil ID = profile (Data col Q)
  fileName = uploadName_('sick', key, code, id, name); // the server names the file, never the browser
  var bytes = Utilities.base64Decode(base64Data);
  assertValidPdfBytes(bytes);
  var blob = Utilities.newBlob(bytes, 'application/pdf', fileName);
  var file = DriveApp.getFolderById('1hmDFt8N5pHcN_12DYjJjc6iSRe03HIDT').createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  var destSheet = SpreadsheetApp.openById('1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU').getSheetByName('UploadedData');
  upsertUploadRow(destSheet, code, [new Date(), name, id, summary, code, file.getUrl()]);

  return file.getUrl();
}

// Vacation-upload sibling of getSickLeaveSummaries/uploadSickLeavePdf: dropdown from
// Vacation!BS, Code from Vacation!J, saved to a different Drive folder + sheet tab.
function getVacationUploadSummaries(userId) {
  var sheet = ss.getSheetByName('Vacation');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var dataC = sheet.getRange(2, 3, lastRow - 1, 1).getValues();    // ID
  var dataJ = sheet.getRange(2, 10, lastRow - 1, 1).getValues();   // Code (col J)
  var dataBS = sheet.getRange(2, 71, lastRow - 1, 1).getValues();  // Summary (col BS)

  var result = [];
  for (var i = 0; i < dataC.length; i++) {
    var rowId = dataC[i][0] ? dataC[i][0].toString().trim() : '';
    var summary = dataBS[i][0] ? dataBS[i][0].toString().trim() : '';
    var code = dataJ[i][0] ? dataJ[i][0].toString().trim() : '';
    if (rowId === userId.toString().trim() && summary !== '') {
      result.push({summary: summary, code: code});
    }
  }
  return result;
}

function uploadVacationPdf(base64Data, fileName, name, id, summary, code, key, civilId) {
  assertUploadForm_('vacation', key, civilId, id); // template fits the category + Civil ID = profile (Data col Q)
  assertVacationKind_(key, code, id);
  fileName = uploadName_('vacation', key, code, id, name); // the server names the file, never the browser
  var bytes = Utilities.base64Decode(base64Data);
  assertValidPdfBytes(bytes);
  var blob = Utilities.newBlob(bytes, 'application/pdf', fileName);
  var file = DriveApp.getFolderById('1tH-pHaE56TqdZnoeo0U70QF2SGeXmduC').createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  var destSheet = SpreadsheetApp.openById('1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU').getSheetByName('UploadedVacations');
  upsertUploadRow(destSheet, code, [new Date(), name, id, summary, code, file.getUrl()]);

  return file.getUrl();
}

// اقرار عودة upload: same dropdown source as uploadVacationPdf (Vacation!BS/J via
// getVacationUploadSummaries), different Drive folder + destination tab.
function uploadEqrarAwdahPdf(base64Data, fileName, name, id, summary, code, key, civilId) {
  assertUploadForm_('eqrarawdah', key, civilId, id); // template fits the category + Civil ID = profile (Data col Q)
  fileName = uploadName_('eqrarawdah', key, code, id, name); // the server names the file, never the browser
  var bytes = Utilities.base64Decode(base64Data);
  assertValidPdfBytes(bytes);
  var blob = Utilities.newBlob(bytes, 'application/pdf', fileName);
  var file = DriveApp.getFolderById('1jxs7InR6x0BLApf6OiDOzTattVbP-AW3').createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  var destSheet = SpreadsheetApp.openById('1Q0E90y1l90KXye8vt0EZjr2hEPeKx-pRdb2gJlXspPU').getSheetByName('UploadedEqrarawdah');
  upsertUploadRow(destSheet, code, [new Date(), name, id, summary, code, file.getUrl()]);

  return file.getUrl();
}

//Function to generate PDF from Sheet
// === MENU ===
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('PDF Tools')
    .addItem('Generate PDF', 'showGeneratePdfDialog')
    .addToUi();
}

function showGeneratePdfDialog() {
  var html = HtmlService.createHtmlOutput(`
    <style>
      body { font-family: Arial, sans-serif; padding: 20px; }
      button { margin: 8px 4px; padding: 10px 20px; cursor: pointer; border: none; border-radius: 4px; font-size: 14px; }
      .btn-all { background: purple; color: white; width: 100%; }
      .btn-range { background: blue; color: white; width: 100%; }
      input { width: 100%; padding: 8px; margin: 8px 0; box-sizing: border-box; border: 1px solid #ddd; border-radius: 4px; }
      #rangeSection { display: none; margin-top: 10px; }
      #status { margin-top: 12px; font-size: 13px; color: #555; }
    </style>

    <h3>Generate PDF</h3>
    <p style="font-size:13px; color:#666;">
      Generates PDF for rows where column M = "Approved by Admin" and column BD is empty.
    </p>

    <button class="btn-all" onclick="submitAll()">1. Generate All Rows</button>
    <button class="btn-range" onclick="showRange()">2. Generate Specific Row(s)</button>

    <div id="rangeSection">
      <label style="font-size:13px;">Enter row number(s):</label>
      <input type="text" id="rangeInput" placeholder="e.g: 1000 or 5-10 or 2,3,10,20">
      <button class="btn-range" onclick="submitRange()">Generate</button>
      <p style="font-size:11px; color:#888;">
        • Single row: <b>1000</b><br>
        • Range: <b>5-10</b><br>
        • Multiple: <b>2,3,10,20</b>
      </p>
    </div>

    <div id="status"></div>

    <script>
      function showRange() {
        document.getElementById('rangeSection').style.display = 'block';
      }

      function submitAll() {
        document.getElementById('status').innerText = 'Processing... please wait.';
        google.script.run
          .withSuccessHandler(function(msg) {
            document.getElementById('status').innerText = msg;
          })
          .withFailureHandler(function(err) {
            document.getElementById('status').innerText = 'Error: ' + err.message;
          })
          .generatePdfAll();
      }

      function submitRange() {
        var input = document.getElementById('rangeInput').value.trim();
        if (!input) {
          document.getElementById('status').innerText = 'Please enter row number(s).';
          return;
        }
        document.getElementById('status').innerText = 'Processing... please wait.';
        google.script.run
          .withSuccessHandler(function(msg) {
            document.getElementById('status').innerText = msg;
          })
          .withFailureHandler(function(err) {
            document.getElementById('status').innerText = 'Error: ' + err.message;
          })
          .generatePdfRange(input);
      }
    </script>
  `)
  .setWidth(400)
  .setHeight(380);

  SpreadsheetApp.getUi().showModalDialog(html, 'Generate PDF');
}

// === PARSE ROW INPUT ===
// Parses input like "1000", "5-10", "2,3,10,20" into array of row numbers
function parseRowInput(input) {
  var rows = [];

  // Split by comma first
  var parts = input.split(',');
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim();

    if (part.indexOf('-') !== -1) {
      // Range: e.g. "5-10"
      var bounds = part.split('-');
      var start = parseInt(bounds[0].trim());
      var end = parseInt(bounds[1].trim());
      if (!isNaN(start) && !isNaN(end) && start <= end) {
        for (var r = start; r <= end; r++) {
          rows.push(r);
        }
      }
    } else {
      // Single row
      var num = parseInt(part);
      if (!isNaN(num)) rows.push(num);
    }
  }

  // Remove duplicates
  return rows.filter(function(v, i, a) { return a.indexOf(v) === i; });
}

// === GENERATE PDF ALL ===
// Generate PDF for all rows where M = "Approved by Admin" and BD is empty
function generatePdfAll() {
  var sheet = ss.getSheetByName('Vacation');
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 'No data found.';

  var allData = sheet.getDataRange().getValues();
  var targetRows = [];

  for (var i = 1; i < allData.length; i++) { // i=1 skip header
    var approvalStatus = allData[i][12] ? allData[i][12].toString().trim() : '';
    var pdfUrl = allData[i][55] ? allData[i][55].toString().trim() : '';
    if (approvalStatus === 'Approved by Admin' && pdfUrl === '') {
      targetRows.push(i + 1); // Convert to sheet row (1-based + header)
    }
  }

  if (targetRows.length === 0) return 'No rows to process. Either all PDFs exist or no "Approved by Admin" rows found.';

  var successCount = 0;
  var failCount = 0;

  for (var j = 0; j < targetRows.length; j++) {
    var result = generatePdfForRow(sheet, targetRows[j]);
    if (result) successCount++; else failCount++;
  }

  return 'Done! Success: ' + successCount + ' | Failed: ' + failCount + ' | Total processed: ' + targetRows.length;
}

// === GENERATE PDF RANGE ===
// Generate PDF for specific rows based on user input
function generatePdfRange(input) {
  var sheet = ss.getSheetByName('Vacation');
  var rows = parseRowInput(input);

  if (rows.length === 0) return 'Invalid input. Please check your row numbers.';

  var successCount = 0;
  var failCount = 0;
  var skippedCount = 0;

  for (var j = 0; j < rows.length; j++) {
    var sheetRow = rows[j]; // User inputs actual sheet row number (including header)
    var rowData = sheet.getRange(sheetRow, 1, 1, sheet.getLastColumn()).getValues()[0];

    var approvalStatus = rowData[12] ? rowData[12].toString().trim() : '';
    var pdfUrl = rowData[55] ? rowData[55].toString().trim() : '';

    // Skip if not approved or PDF already exists
    if (approvalStatus !== 'Approved by Admin') {
      skippedCount++;
      Logger.log('Row ' + sheetRow + ' skipped: not approved');
      continue;
    }
    if (pdfUrl !== '') {
      skippedCount++;
      Logger.log('Row ' + sheetRow + ' skipped: PDF already exists');
      continue;
    }

    var result = generatePdfForRow(sheet, sheetRow);
    if (result) successCount++; else failCount++;
  }

  return 'Done! Success: ' + successCount + ' | Failed: ' + failCount + ' | Skipped: ' + skippedCount;
}

// === CORE: GENERATE PDF FOR A SINGLE ROW ===
function generatePdfForRow(sheet, sheetRow) {
  try {
    var allData = sheet.getDataRange().getValues();
    var rowData = allData[sheetRow - 1]; // Convert to 0-based index

    var question3 = rowData[4] ? rowData[4].toString().trim() : '';
    var name3 = rowData[1] ? rowData[1].toString().trim() : '';

// Templet : '1xq161kF7zt5owlpsbdX3iTbJr9RHHKB0fDOrJABB3I4' : '1mdKOlv1ab7eB4es0dM-6qN_uz-Zr3m0yd9FH2Oxc7AY';
// Folder : '1nn7JX9PIu8rMlpGLlenumR6UkBjnLdqt' : '1QJg2A67cEq7jvvSp3k4h2aC0PLduTxFn';
    var templateId = (question3 === "Vacation" || question3 === "تمديد")
      ? '1xq161kF7zt5owlpsbdX3iTbJr9RHHKB0fDOrJABB3I4'
      : '1mdKOlv1ab7eB4es0dM-6qN_uz-Zr3m0yd9FH2Oxc7AY';

    var folderId = (question3 === "Vacation" || question3 === "تمديد")
      ? '1nn7JX9PIu8rMlpGLlenumR6UkBjnLdqt'
      : '1QJg2A67cEq7jvvSp3k4h2aC0PLduTxFn';

    var replacements;
    if (question3 === "Vacation" || question3 === "تمديد") {
      replacements = {
        '{Timestamp}': rowData[0] ? formatDate(rowData[0], 'YYYY-MM-DD') : '',
        '{Name}': rowData[48] ? rowData[48].toString() : '',
        '{ID}': rowData[2] ? rowData[2].toString() : '',
        '{Civil ID}': rowData[49] ? rowData[49].toString() : '',
        '{Nationality}': rowData[50] ? rowData[50].toString() : '',
        '{Job title}': rowData[51] ? rowData[51].toString() : '',
        '{Mobile No.}': rowData[52] ? rowData[52].toString() : '',
        '{المركز}': rowData[53] ? rowData[53].toString() : '',
        '{تاريخ التعيين بالوزارة}': rowData[54] ? formatDate(rowData[54], 'YYYY-MM-DD') : '',
        '{From Date}': rowData[5] ? formatDate(rowData[5], 'YYYY-MM-DD') : '',
        '{To Date}': rowData[6] ? formatDate(rowData[6], 'YYYY-MM-DD') : '',
        '{No.Days}': rowData[7] ? rowData[7] : ''
      };
    } else {
      var colT = rowData[19] !== "" && rowData[19] !== null ? Number(rowData[19]) : 0;
      var activeDays = Math.abs(Math.abs(colT + 1) - 4);
      var remainingDays = Math.abs(colT + 1);
      replacements = {
        '{Day}': rowData[24] ? rowData[24] : '',
        '{From Date}': rowData[5] ? formatDate(rowData[5], 'YYYY-MM-DD') : '',
        '{Name}': rowData[48] ? rowData[48].toString() : '',
        '{Civil ID}': rowData[49] ? rowData[49].toString() : '',
        '{ID}': rowData[2] ? rowData[2].toString() : '',
        '{Job title}': rowData[51] ? rowData[51].toString() : '',
        '{المركز}': rowData[53] ? rowData[53].toString() : '',
        '{ad}': activeDays.toString(),
        '{rd}': remainingDays.toString()
      };
    }

    // Copy template and replace labels
    var template = DriveApp.getFileById(templateId);
    var copy = template.makeCopy(
      name3 + ', ' + rowData[9] + ', ' + formatDate(rowData[5], 'YYYY-MM-DD'),
      DriveApp.getFolderById(folderId)
    );

    var doc = DocumentApp.openById(copy.getId());
    var body = doc.getBody();
    for (var label in replacements) {
      body.replaceText(label, replacements[label]);
    }
    doc.saveAndClose();

    // Convert to PDF
    var pdfBlob = copy.getAs('application/pdf');
    var pdfFile = DriveApp.getFolderById(folderId).createFile(pdfBlob);
    DriveApp.getFileById(copy.getId()).setTrashed(true);

    // Save PDF URL to column BD (56)
    sheet.getRange(sheetRow, 56).setValue(pdfFile.getUrl());

    Logger.log('Row ' + sheetRow + ' PDF generated: ' + pdfFile.getUrl());
    return true;

  } catch (e) {
    Logger.log('Row ' + sheetRow + ' Error: ' + e.toString());
    return false;
  }
}

function testRun() {
  let xx;
  let aa = 'abcd';
  let bb = 123;
  xx = aa == 'abc' || bb == 123 ? 'ok' : 'other';
  console.log('xx: ', xx)
}

// One-off diagnostic: measures how much the "Vacation" sheet's full-column-A scan in
// saveData3() (line ~241) actually costs vs. a range bounded to getLastRow(), on the
// real data. Run manually from the Apps Script editor (select this function, click Run),
// then check View > Logs. Safe to delete once you've read the results.
function diagnoseVacationSheetSize() {
  var sheet = ss.getSheetByName('Vacation');

  var maxRows = sheet.getMaxRows();  // total rows the sheet is sized to
  var lastRow = sheet.getLastRow();  // last row with content in ANY column

  // Current method: read the entire column A
  var t0 = Date.now();
  var fullColCount = sheet.getRange("A:A").getValues().filter(String).length;
  var fullColMs = Date.now() - t0;

  // Proposed method: read column A only up to getLastRow()
  var t1 = Date.now();
  var boundedCount = sheet.getRange(1, 1, lastRow, 1).getValues().filter(String).length;
  var boundedMs = Date.now() - t1;

  var report =
    'Vacation sheet diagnostic:\n' +
    '- Sheet dimension (getMaxRows): ' + maxRows + ' rows\n' +
    '- Last row with any content (getLastRow): ' + lastRow + '\n' +
    '- Extra empty rows read today past getLastRow(): ' + (maxRows - lastRow) + '\n' +
    '- Result match (both methods must agree): ' + (fullColCount === boundedCount ? 'YES' : 'MISMATCH - investigate before applying fix #3') + '\n' +
    '- Current method (full column A): ' + fullColCount + ' rows counted, took ' + fullColMs + ' ms\n' +
    '- Bounded method (up to getLastRow): ' + boundedCount + ' rows counted, took ' + boundedMs + ' ms\n' +
    '- Time saved per submission (approx): ' + (fullColMs - boundedMs) + ' ms';

  Logger.log(report);

  try {
    SpreadsheetApp.getUi().alert(report);
  } catch (e) {
    // No UI context available (e.g. triggered outside the Sheets editor) - Logger.log above still has the results.
  }

  return report;
}

// Inlines another project .html file into index.html via <?!= include('Name'); ?>.
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// ===== Guided tour (Tour.html) =====
// First-login flag lives in the Information sheet, column headed "TourDone" (found by header,
// created on first write). Empty = show the tour automatically; a timestamp = already seen.
// To show it again for a doctor, clear their cell in that column.
function getTourCell_(id, createColumn) {
  var sheet = ss.getSheetByName('Information');
  var lastCol = sheet.getLastColumn();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var col = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0].indexOf('TourDone') + 1;
  if (!col) {
    if (!createColumn) return null;
    if (lastCol >= sheet.getMaxColumns()) sheet.insertColumnAfter(lastCol);
    col = lastCol + 1;
    sheet.getRange(1, col).setValue('TourDone');
  }
  var ids = sheet.getRange(2, 2, lastRow - 1, 1).getDisplayValues(); // col B = ID, same as getData()
  var key = String(id).trim();
  for (var i = 0; i < ids.length; i++) {
    if (ids[i][0].trim() === key) return sheet.getRange(i + 2, col);
  }
  return null;
}

// true = tour already done for this ID; false (incl. column not created yet) = show it.
function getTourStatus(id) {
  var cell = getTourCell_(id, false);
  return !!cell && cell.getValue() !== '';
}

function setTourDone(id) {
  var cell = getTourCell_(id, true);
  if (cell) cell.setValue(new Date());
}

// Admin-only: only spreadsheet owner/editors running it themselves (Apps Script editor) or a real
// installed trigger of this project. Anonymous web visitors have no active-user email.
function requireAdmin_(e) {
  if (e && e.triggerUid && ScriptApp.getProjectTriggers().some(function (t) { return t.getUniqueId() == e.triggerUid; })) return;
  var me = Session.getActiveUser().getEmail();
  var allowed = me && (ss.getOwner().getEmail() === me || ss.getEditors().some(function (u) { return u.getEmail() === me; }));
  if (!allowed) throw new Error('Not authorized.');
}

// ===== READ-ONLY diagnostic: duplicate request rows (run from the Apps Script editor, then read the log) =====
// A duplicate = same values in every user-entered column except the timestamp (col A).
// The gap between copies shows the cause: <5 s double submit, 5 s-5 min retry after an error, >5 min sent again on purpose.
// The Cancellation tabs have no own timestamp: there a duplicate = the same request key (col A) more than once.
function diagnoseDuplicates() {
  requireAdmin_(); // editor/owner only: this web app also serves anonymous visitors
  var tabs = [
    { name: 'Permission', cols: 7 }, { name: 'SickLeave', cols: 8 }, { name: 'Vacation', cols: 9 },
    { name: 'WeekendDutyChange', cols: 8 },
    { name: 'Cancellation Permission', cols: 1, keyOnly: true }, { name: 'Cancellation SickLeave', cols: 1, keyOnly: true },
    { name: 'CancellationVacation', cols: 1, keyOnly: true }
  ];
  var out = ['DUPLICATES REPORT ' + new Date().toISOString()];
  tabs.forEach(function (t) {
    var sh = ss.getSheetByName(t.name);
    if (!sh) { out.push('\n## ' + t.name + ': TAB NOT FOUND'); return; }
    var n = sh.getLastRow() - 1;
    if (n < 1) { out.push('\n## ' + t.name + ': empty'); return; }
    var disp = sh.getRange(2, 1, n, t.cols).getDisplayValues();
    var ts = sh.getRange(2, 1, n, 1).getValues();
    var groups = {}, rows = 0;
    for (var i = 0; i < n; i++) {
      if (String(disp[i][0]).trim() === '') continue;
      rows++;
      var key = t.keyOnly ? disp[i][0] : JSON.stringify(disp[i].slice(1).map(function (v) { return String(v).trim(); }));
      (groups[key] = groups[key] || []).push(i);
    }
    var dupGroups = 0, extra = 0, b = { '<5s': 0, '5s-1min': 0, '1-5min': 0, '5-60min': 0, '>1h': 0, 'n/a': 0 }, months = {}, examples = [];
    Object.keys(groups).forEach(function (k) {
      var g = groups[k];
      if (g.length < 2) return;
      dupGroups++; extra += g.length - 1;
      var gaps = [];
      for (var j = 1; j < g.length; j++) {
        var a = ts[g[j - 1]][0], c = ts[g[j]][0];
        var m = c instanceof Date ? Utilities.formatDate(c, 'GMT+3', 'yyyy-MM') : '?';
        months[m] = (months[m] || 0) + 1;
        if (t.keyOnly || !(a instanceof Date) || !(c instanceof Date)) { b['n/a']++; gaps.push('?'); continue; }
        var s = Math.abs(c - a) / 1000;
        b[s < 5 ? '<5s' : s < 60 ? '5s-1min' : s < 300 ? '1-5min' : s < 3600 ? '5-60min' : '>1h']++;
        gaps.push(Math.round(s) + 's');
      }
      if (examples.length < 12) examples.push('rows ' + g.map(function (x) { return x + 2; }).join(',') + ' | ID ' + (t.keyOnly ? '-' : disp[g[0]][2]) + ' | gaps ' + gaps.join(','));
    });
    out.push('\n## ' + t.name + ': ' + rows + ' rows, ' + dupGroups + ' duplicate groups, ' + extra + ' extra rows');
    if (extra) {
      out.push('gaps: ' + JSON.stringify(b));
      out.push('extra rows per month: ' + JSON.stringify(months));
      out = out.concat(examples);
    }
  });
  Logger.log(out.join('\n'));
  return out.join('\n');
}

// ===== READ-ONLY review list of existing duplicate request rows (run from the Apps Script editor) =====
// Same rule as the live guard (saveOnce_): same ID + same request fields; cancelled rows don't count.
// Nothing in THIS spreadsheet is changed: the list goes into a NEW spreadsheet in your Drive (link in the log).
// In each group one row is marked KEEP (the first with an approval status, else the earliest); the rest DELETE?.
function buildDuplicateReviewList() {
  requireAdmin_();
  var tz = ss.getSpreadsheetTimeZone();
  var tabs = [
    { name: 'Permission', fields: [3, 7], cancel: 16, status: [10] },
    { name: 'SickLeave', fields: [3, 8], cancel: 16, status: [11] },
    { name: 'Vacation', fields: [3, 9], cancel: 21, status: [12, 13] },
    { name: 'WeekendDutyChange', fields: [3, 8], cancel: 0, status: [11] }
  ];
  var out = [['Group', 'Tab', 'Row', 'Suggested', 'Timestamp', 'Minutes after previous copy', 'ID', 'Name', 'Request', 'Status']];
  var summary = [['Tab', 'Duplicate groups', 'Rows marked DELETE?']];
  var group = 0;
  tabs.forEach(function (t) {
    var sh = ss.getSheetByName(t.name);
    var n = sh ? sh.getLastRow() - 1 : 0;
    if (n < 1) { summary.push([t.name, 0, 0]); return; }
    var w = Math.max(t.fields[1], t.cancel, Math.max.apply(null, t.status));
    var vals = sh.getRange(2, 1, n, w).getValues();
    var disp = sh.getRange(2, 1, n, w).getDisplayValues();
    var groups = {}, order = [];
    for (var i = 0; i < n; i++) {
      if (String(disp[i][0]).trim() === '') continue;
      if (t.cancel && String(vals[i][t.cancel - 1]).trim() === 'Submitted') continue;
      var key = vals[i].slice(t.fields[0] - 1, t.fields[1]).map(function (v) { return sameValue_(v, tz); }).join('\u0001');
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(i);
    }
    var statusOf = function (i) { return t.status.map(function (c) { return String(disp[i][c - 1]).trim(); }).filter(String).join(' / '); };
    var g = 0, del = 0;
    order.forEach(function (k) {
      var rows = groups[k];
      if (rows.length < 2) return;
      group++; g++;
      var keep = rows.filter(statusOf)[0];
      if (keep === undefined) keep = rows[0];
      rows.forEach(function (i, j) {
        var prev = j ? vals[rows[j - 1]][0] : null;
        var gap = prev instanceof Date && vals[i][0] instanceof Date ? Math.round((vals[i][0] - prev) / 60000) : '';
        if (i !== keep) del++;
        out.push([group, t.name, i + 2, i === keep ? 'KEEP' : 'DELETE?', disp[i][0], gap, disp[i][2], disp[i][1],
                  disp[i].slice(3, t.fields[1]).join(' | '), statusOf(i)]);
      });
    });
    summary.push([t.name, g, del]);
  });
  var book = SpreadsheetApp.create('ID 2026 - duplicate review ' + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm'));
  var review = book.getSheets()[0].setName('Review');
  review.getRange(1, 1, out.length, out[0].length).setValues(out);
  review.setFrozenRows(1);
  book.insertSheet('Summary').getRange(1, 1, summary.length, 3).setValues(summary);
  Logger.log('Duplicate review list: ' + book.getUrl());
  return book.getUrl();
}

// ===== READ-ONLY diagnostic: formula load (submit-speed investigation, 2026-12-03; run from the editor) =====
// For every tab: rows x cols, formula cells, heavy functions, and how many formulas read each request tab.
// A new request row makes every formula that reads that tab recalculate, so this shows what each submit triggers.
// Also: the recalculation setting, the project triggers, and how long a full read of each request tab takes.
function diagnoseFormulaLoad() {
  requireAdmin_();
  var t0 = Date.now();
  var requestTabs = ['Permission', 'SickLeave', 'Vacation', 'WeekendDutyChange', 'EqrarAwdah'];
  var heavy = ['ARRAYFORMULA', 'QUERY', 'FILTER', 'SORT', 'UNIQUE', 'COUNTIFS', 'COUNTIF', 'SUMIFS', 'SUMPRODUCT', 'MATCH', 'VLOOKUP',
               'XLOOKUP', 'INDEX', 'IMPORTRANGE', 'INDIRECT', 'OFFSET', 'TODAY', 'NOW', 'REGEXMATCH', 'TEXTJOIN', 'LAMBDA', 'MAP', 'BYROW'];
  var out = ['FORMULA LOAD REPORT ' + new Date().toISOString(),
             'Recalculation setting: ' + ss.getRecalculationInterval(),
             'Triggers: ' + ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction() + ' (' + t.getEventType() + ')'; }).join(', ')];
  var rows = [], readers = {};
  requestTabs.forEach(function (n) { readers[n] = []; });
  ss.getSheets().forEach(function (sh) {
    var r = sh.getLastRow(), c = sh.getLastColumn();
    if (r < 1 || c < 1) { rows.push([sh.getName(), r, c, 0, {}]); return; }
    var f = sh.getRange(1, 1, r, c).getFormulas();
    var count = 0, fn = {}, reads = {};
    f.forEach(function (line) { line.forEach(function (x) {
      if (!x) return;
      count++;
      var up = x.toUpperCase();
      heavy.forEach(function (h) { if (up.indexOf(h + '(') > -1) fn[h] = (fn[h] || 0) + 1; });
      requestTabs.forEach(function (n) { if (x.indexOf(n + '!') > -1 || x.indexOf("'" + n + "'!") > -1) reads[n] = (reads[n] || 0) + 1; });
    }); });
    requestTabs.forEach(function (n) { if (reads[n]) readers[n].push(sh.getName() + ' (' + reads[n] + ')'); });
    rows.push([sh.getName(), r, c, count, fn]);
  });
  rows.sort(function (a, b) { return b[3] - a[3]; });
  out.push('\n## Tabs by number of formulas (name: rows x cols, formulas, heavy functions)');
  rows.forEach(function (x) {
    if (!x[3]) return;
    out.push(x[0] + ': ' + x[1] + ' x ' + x[2] + ', ' + x[3] + ' formulas, ' + JSON.stringify(x[4]));
  });
  out.push('\n## Tabs whose formulas read each request tab (formula count)');
  requestTabs.forEach(function (n) { out.push(n + ' <- ' + (readers[n].join(', ') || 'none')); });
  out.push('\n## Full read of each request tab (what the duplicate check does)');
  requestTabs.forEach(function (n) {
    var sh = ss.getSheetByName(n);
    if (!sh || sh.getLastRow() < 2) return;
    var t = Date.now();
    sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(sh.getLastColumn(), 24)).getValues();
    out.push(n + ': ' + (sh.getLastRow() - 1) + ' rows read in ' + (Date.now() - t) + ' ms');
  });
  out.push('\nReport took ' + (Date.now() - t0) + ' ms');
  Logger.log(out.join('\n'));
  return out.join('\n');
}

// ===== READ-ONLY diagnostic: what recalculates after a new request row (ported from ID 2027, 2026-12-03) =====
// One run for all 5 request tabs: formulas are read once and reused; one log entry per tab of each chain.
function diagnoseAllChains() {
  requireAdmin_();
  var cache = {};
  ['Permission', 'SickLeave', 'Vacation', 'EqrarAwdah', 'WeekendDutyChange'].forEach(function (t) { diagnoseFormulaChain(t, cache); });
  return 'done';
}
// Follows the chain Permission -> tabs whose formulas read it -> tabs reading those (exact tab names), and lists each
// tab's distinct formulas in R1C1 form (copies down the rows collapse into one line "N x formula").

function diagnoseFormulaChain(startTab, cache) {
  requireAdmin_();
  startTab = startTab || 'Permission';
  var formulas = cache || {};
  if (!Object.keys(formulas).length) ss.getSheets().forEach(function (sh) {
    var r = sh.getLastRow(), c = sh.getLastColumn();
    formulas[sh.getName()] = r && c ? sh.getRange(1, 1, r, c).getFormulasR1C1() : [];
  });
  var esc = function (n) { return n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  var reads = function (tab, name) { // does a formula in `tab` read sheet `name`? (exact name, quoted or not)
    var re = new RegExp("(^|[^\\w'])" + esc(name) + "!|'" + esc(name).replace(/'/g, "''") + "'!");
    return formulas[tab].some(function (line) { return line.some(function (f) { return f && re.test(f); }); });
  };
  var chain = [[startTab, 'start']], seen = {}; seen[startTab] = true;
  for (var i = 0; i < chain.length && chain.length < 40; i++) {
    Object.keys(formulas).forEach(function (tab) {
      if (!seen[tab] && reads(tab, chain[i][0])) { seen[tab] = true; chain.push([tab, 'reads ' + chain[i][0]]); }
    });
  }
  var out = ['FORMULA CHAIN from ' + startTab + ' ' + new Date().toISOString() + ' (' + chain.length + ' tabs: ' +
             chain.map(function (x) { return x[0]; }).join(', ') + ')'];
  Logger.log(out[0]);
  chain.forEach(function (x, idx) {
    var block = [];
    var count = {}, order = [];
    formulas[x[0]].forEach(function (line, r) { line.forEach(function (f, c) {
      if (!f) return;
      if (!count[f]) { count[f] = { n: 0, at: 'R' + (r + 1) + 'C' + (c + 1) }; order.push(f); }
      count[f].n++;
    }); });
    block.push('## ' + x[0] + ' (' + x[1] + '): ' + order.length + ' distinct formulas');
    // one log entry per tab so nothing gets truncated; the start tab shows more of its own formulas
    order.sort(function (a, b) { return count[b].n - count[a].n; }).slice(0, idx === 0 ? 45 : 12).forEach(function (f) {
      block.push(count[f].n + ' x (first at ' + count[f].at + ') ' + (f.length > 240 ? f.slice(0, 240) + '…' : f));
    });
    Logger.log(block.join('\n'));
    out = out.concat(block);
  });
  return out.join('\n');
}

// ===== One-time sheet fix: Permission submit speed (user OK'd 2026-12-03 after making a backup copy) =====
// Measured: a Permission submit waited ~42 s for this recalculation loop after every new row:
//   Permission!N ("Total of", 9,861 per-row INDEX/MATCH) -> show_this_month!E -> current_month_filter (FILTER of
//   Permission!B:J, incl. the description col I) -> Permission!I (built from N) -> ...
// Fix 1: current_month_filter / History_filter copy B:G and J only (cols G-H of their output become blank; the
//        counting formulas use only A, F and I) -> the loop is broken.
// Fix 2: Permission!N = ONE array formula instead of 9,861 copies (same values; new rows included automatically).
// Safety: runs only if the 3 formulas are exactly the analysed ones; compares all results before/after
// (monthly totals, both filters except their cols G-H, Permission N and I) and puts the old formulas back if
// anything differs. Run it once from the editor at a quiet time (a submit during the run could cause a rollback).
// Fix 2 is DROPPED (user's choice 2026-12-03, after 3 failed attempts; its rollback rewrote N in one bulk
// setFormulasR1C1 and left 1,503 cells holding "#ERROR!" -> repaired by repairPermissionAfterFix2). Disabled:
var FIX2_DISABLED_ = 'DISABLED: fix 2 (one formula for Permission N) was dropped on 2026-12-03. Nothing changed.';
function applyPermissionSpeedFix() { Logger.log(FIX2_DISABLED_); return FIX2_DISABLED_; }
// Fix 1 only (the two filters): applied 2026-12-03, identical results.
function applyPermissionLoopFix() { return applyPermissionSpeedFix_(true, false); }
// Fix 2 only (Permission!N). The first try showed #REF! because N also holds 1,503 pre-filled copies BELOW the
// data (rows up to max rows, found by diagnosePermissionN) that blocked the spill; N is now cleared to max rows.
function applyPermissionNFix() { Logger.log(FIX2_DISABLED_); return FIX2_DISABLED_; }

function applyPermissionSpeedFix_(withFilters, withN) {
  requireAdmin_();
  var OLD = {
    cmf: '=FILTER(Permission!C[1]:C[9],ISBETWEEN(Permission!C[4]:C[4],show_this_month!R[-1]C[6],EOMONTH(show_this_month!R[-1]C[6],0)),Permission!C[9]:C[9]="Approved by Team Leader")',
    hf: '=FILTER(Permission!C[1]:C[9],ISBETWEEN(Permission!C[4]:C[4],show_History!R[-1]C[5],EOMONTH(show_History!R[-1]C[5],0)),Permission!C[9]:C[9]="Approved by Team Leader")',
    n: '=IFERROR(INDEX(show_this_month!R2C[-9]:C[-9],MATCH(R[0]C[-12],show_this_month!R2C1:C1,0)))'
  };
  var NEW = {
    cmf: '=ARRAYFORMULA(FILTER({Permission!B:G,LEFT(Permission!J:J,0),LEFT(Permission!J:J,0),Permission!J:J},ISBETWEEN(Permission!E:E,show_this_month!G1,EOMONTH(show_this_month!G1,0)),Permission!J:J="Approved by Team Leader"))',
    hf: '=ARRAYFORMULA(FILTER({Permission!B:G,LEFT(Permission!J:J,0),LEFT(Permission!J:J,0),Permission!J:J},ISBETWEEN(Permission!E:E,show_History!F1,EOMONTH(show_History!F1,0)),Permission!J:J="Approved by Team Leader"))',
    // E2:E&"" keeps an EMPTY total empty (like the old INDEX): show_this_month!E has its SUM only in its first
    // 400 rows, and VLOOKUP alone turned those empties into 0 (seen on row 9863 in the 2nd run -> rolled back).
    n: '=ARRAYFORMULA(IF(B2:B="",,IFERROR(VLOOKUP(B2:B,{show_this_month!A2:A,show_this_month!E2:E&""},2,FALSE))))'
  };
  var what = withFilters && withN ? 'fix 1 + 2' : withFilters ? 'fix 1 only: the two filters' : 'fix 2 only: Permission N';
  var out = ['PERMISSION SPEED FIX (' + what + ') ' + new Date().toISOString()];
  var done = function (msg) { out.push(msg); Logger.log(out.join('\n')); return out.join('\n'); };
  var cmf = ss.getSheetByName('current_month_filter').getRange('A2');
  var hf = ss.getSheetByName('History_filter').getRange('A2');
  var perm = ss.getSheetByName('Permission');
  var last = perm.getLastRow();
  var nRange = perm.getRange(2, 14, perm.getMaxRows() - 1, 1); // ALL of N below the header, incl. pre-filled rows
  var oldN = nRange.getFormulasR1C1();

  var bad = [];
  if (withFilters && cmf.getFormulaR1C1() !== OLD.cmf) bad.push('current_month_filter!A2');
  if (withFilters && hf.getFormulaR1C1() !== OLD.hf) bad.push('History_filter!A2');
  if (withN && oldN.some(function (r) { return r[0] !== '' && r[0] !== OLD.n; })) bad.push('Permission!N');
  if (bad.length) return done('STOPPED: these formulas are not the ones analysed: ' + bad.join(', ') + '. Nothing changed.');

  var read = function (name, w) { var sh = ss.getSheetByName(name), r = sh.getLastRow(); return r < 2 ? [] : sh.getRange(2, 1, r - 1, w).getDisplayValues(); };
  var snap = function () {
    return { 'current_month_filter': read('current_month_filter', 9), 'History_filter': read('History_filter', 9),
             'show_this_month': read('show_this_month', 5), 'show_History': read('show_History', 5),
             'Permission N': perm.getRange(2, 14, last - 1, 1).getDisplayValues(), 'Permission I': perm.getRange(2, 9, last - 1, 1).getDisplayValues() };
  };
  var t = Date.now();
  var before = snap();
  out.push('Before: read in ' + (Date.now() - t) + ' ms (' + before['current_month_filter'].length + ' rows this month, ' + (last - 1) + ' Permission rows)');

  if (withFilters) {
    cmf.setFormula(NEW.cmf);
    hf.setFormula(NEW.hf);
  }
  if (withN) {
    nRange.clearContent();
    perm.getRange('N2').setFormula(NEW.n);
  }
  SpreadsheetApp.flush();
  t = Date.now();
  var after = snap();
  out.push('After: read in ' + (Date.now() - t) + ' ms');

  var diffs = [];
  Object.keys(before).forEach(function (k) {
    var a = before[k], b = after[k];
    if (a.length !== b.length) { diffs.push(k + ': ' + a.length + ' rows before, ' + b.length + ' after'); return; }
    a.forEach(function (row, i) { row.forEach(function (v, c) {
      if ((k === 'current_month_filter' || k === 'History_filter') && (c === 6 || c === 7)) return; // blank by design
      if (v !== b[i][c]) diffs.push(k + ' row ' + (i + 2) + ' col ' + (c + 1) + ': "' + v + '" -> "' + b[i][c] + '"');
    }); });
  });
  if (diffs.length) {
    if (withFilters) {
      cmf.setFormulaR1C1(OLD.cmf);
      hf.setFormulaR1C1(OLD.hf);
    }
    if (withN) nRange.setFormulasR1C1(oldN);
    SpreadsheetApp.flush();
    return done('ROLLED BACK: ' + diffs.length + ' values changed, old formulas restored. First ones:\n' + diffs.slice(0, 10).join('\n'));
  }
  return done('APPLIED (' + what + '): all results identical (monthly totals, both filters, Permission N and I). ' +
              'Next: submit one Permission and send its saveData log to compare with the 47.9 s before.');
}

// ===== One-time sheet fix: Vacation loop (user OK'd 2026-12-03: "only B"; Approved_Vacations col K may be empty) =====
// Loop: Vacation!T "Arathe" -> Vacation_Summary (SUMIFS) -> Approved_Vacations (FILTER of Vacation!A:R incl. K)
//       -> Vacation!K (description includes T) -> ...  Vacation_Summary uses only B, E, H, Q, R of Approved_Vacations
//       and Vackhafarat only B, F, G, so K can be blank there (same column positions) -> loop broken.
// ONE cell both ways (no bulk rewrite): STOPPED if the formula isn't the analysed one; restores the single old formula
// if any result differs (Approved_Vacations except K, Vacation_Summary, Vackhafarat, Vacation K and T).
function applyVacationLoopFix() {
  requireAdmin_();
  var OLD = '=FILTER(Vacation!C[0]:C[17],Vacation!C[12]:C[12]="Approved by Admin")';
  var NEW = '=ARRAYFORMULA(FILTER({Vacation!A:J,LEFT(Vacation!M:M,0),Vacation!L:R},Vacation!M:M="Approved by Admin"))';
  var out = ['VACATION LOOP FIX ' + new Date().toISOString()];
  var done = function (msg) { out.push(msg); Logger.log(out.join('\n')); return out.join('\n'); };
  var cell = ss.getSheetByName('Approved_Vacations').getRange('A2');
  if (cell.getFormulaR1C1() !== OLD) return done('STOPPED: Approved_Vacations!A2 is not the analysed formula. Nothing changed.');

  var read = function (name, col, w) {
    var sh = ss.getSheetByName(name), r = sh.getLastRow();
    return r < 2 ? [] : sh.getRange(2, col, r - 1, w || sh.getLastColumn()).getDisplayValues();
  };
  var snap = function () {
    return { 'Approved_Vacations': read('Approved_Vacations', 1, 18), 'Vacation_Summary': read('Vacation_Summary', 1),
             'Vackhafarat': read('Vackhafarat', 1), 'Vacation K': read('Vacation', 11, 1), 'Vacation T': read('Vacation', 20, 1) };
  };
  var before = snap();
  out.push('Before: ' + before['Approved_Vacations'].length + ' approved rows, ' + before['Vacation K'].length + ' Vacation rows');
  cell.setFormula(NEW);
  SpreadsheetApp.flush();
  var after = snap();
  // In ID 2027 the user accepted 3 such '(Arathe) = 0' -> '(Arathe) = ' rows; ID 2026 accepts none (ask first).
  var ACCEPTED_ROWS = [], accepted = []; // ID 2026: none accepted (the 3 were ID 2027 rows)
  var diffs = [];
  Object.keys(before).forEach(function (k) {
    var a = before[k], b = after[k];
    if (a.length !== b.length) { diffs.push(k + ': ' + a.length + ' rows before, ' + b.length + ' after'); return; }
    a.forEach(function (row, i) { row.forEach(function (v, c) {
      if (k === 'Approved_Vacations' && c === 10) return; // col K: blank by design
      if (v === b[i][c]) return;
      if (k === 'Vacation K' && ACCEPTED_ROWS.indexOf(i + 2) > -1 && /\(Arathe\) = 0$/.test(v) &&
          b[i][c] === v.slice(0, -1) && after['Vacation T'][i][0] === '') { accepted.push(i + 2); return; }
      diffs.push(k + ' row ' + (i + 2) + ' col ' + (c + 1) + ': "' + v + '" -> "' + b[i][c] + '"');
    }); });
  });
  if (diffs.length) {
    cell.setFormulaR1C1(OLD);
    SpreadsheetApp.flush();
    return done('ROLLED BACK: ' + diffs.length + ' values changed; the single old formula is restored. First ones:\n' + diffs.slice(0, 10).join('\n'));
  }
  return done('APPLIED: all results identical (Approved_Vacations except its col K, Vacation_Summary, Vackhafarat, Vacation K and T)' +
              (accepted.length ? ', except the accepted "(Arathe) = 0" -> "(Arathe) = " on rows ' + accepted.join(', ') : '') + '. ' +
              'Next: submit one Vacation and send its saveData3 Duration (was 21.9 s).');
}

// ===== One-time removal (user OK'd 2026-12-03: "not used, can remove") =====
// Permission!S2: a whole-column COUNTIFS "find duplicates" FILTER (compares every row with every row on each new
// row); PermissionRev!A2: a SORT copy of all of Permission. Clears ONLY those 2 cells, after checking they hold the
// expected formulas and that no other formula reads Permission!S or PermissionRev. Both full formulas are printed
// in the log so they can be pasted back. The PermissionRev tab itself stays (empty).
function removePermissionExtras() {
  requireAdmin_();
  var out = ['REMOVE PERMISSION EXTRAS ' + new Date().toISOString()];
  var done = function (msg) { out.push(msg); Logger.log(out.join('\n')); return out.join('\n'); };
  var s2 = ss.getSheetByName('Permission').getRange('S2');
  var rev = ss.getSheetByName('PermissionRev');
  var a2 = rev ? rev.getRange('A2') : null;
  if (s2.getFormulaR1C1().indexOf('=FILTER(R[0]C[-18]:C[-12], COUNTIFS(') !== 0) return done('STOPPED: Permission!S2 is not the expected COUNTIFS FILTER. Nothing changed.');
  if (!a2 || a2.getFormulaR1C1() !== '=SORT(Permission!R[0]C[0]:C[14],1,0)') return done('STOPPED: PermissionRev!A2 is not the expected SORT. Nothing changed.');
  var readers = [];
  ss.getSheets().forEach(function (sh) {
    var r = sh.getLastRow(), c = sh.getLastColumn(), name = sh.getName();
    if (!r || !c) return;
    sh.getRange(1, 1, r, c).getFormulas().forEach(function (line, i) { line.forEach(function (f, j) {
      if (!f || (name === 'Permission' && i === 1 && j === 18) || (name === 'PermissionRev' && i === 1 && j === 0)) return;
      if (/(^|[^\w'])PermissionRev!|'PermissionRev'!/.test(f) || /(^|[^\w'])Permission!\$?S\$?\d*\b|'Permission'!\$?S\$?\d*\b/.test(f))
        readers.push(name + '!' + sh.getRange(i + 1, j + 1).getA1Notation());
    }); });
  });
  if (readers.length) return done('STOPPED: these formulas read Permission!S or PermissionRev: ' + readers.slice(0, 10).join(', ') + '. Nothing changed.');
  out.push('Permission!S2 was: ' + s2.getFormula());
  out.push('PermissionRev!A2 was: ' + a2.getFormula());
  s2.clearContent();
  a2.clearContent();
  SpreadsheetApp.flush();
  return done(!s2.getFormula() && !a2.getFormula() ? 'REMOVED: both cells cleared (paste the formulas above back to restore).' : 'NOT CLEAN: a cell still holds a formula.');
}

// ===== READ-ONLY: list the test submits made during the speed work (2026-12-03 01:00-05:00, spreadsheet time) =====
// Shows every row in the 5 request tabs submitted in that window, so the user can confirm which are tests
// before anything is deleted. Also shows: cancelled flag + copy in a Cancellation tab, PDF link, approval status.
var TEST_WINDOW_ = ['2026-12-03T01:00:00+03:00', '2026-12-03T05:00:00+03:00'];
var TEST_TABS_ = [
  { name: 'Permission', last: 7, cancel: 16, cancelTab: 'Cancellation Permission' },
  { name: 'SickLeave', last: 8, cancel: 16, cancelTab: 'Cancellation SickLeave' },
  { name: 'Vacation', last: 9, cancel: 21, cancelTab: 'CancellationVacation', pdf: 56 },
  { name: 'EqrarAwdah', last: 10, pdf: 56 },
  { name: 'WeekendDutyChange', last: 8, status: 11 }
];
function testSubmitRows_() {
  var from = new Date(TEST_WINDOW_[0]), to = new Date(TEST_WINDOW_[1]), found = [];
  TEST_TABS_.forEach(function (t) {
    var sh = ss.getSheetByName(t.name);
    var n = sh ? sh.getLastRow() - 1 : 0;
    if (n < 1) return;
    var ts = sh.getRange(2, 1, n, 1).getValues();
    var hits = [];
    ts.forEach(function (x, i) { if (x[0] instanceof Date && x[0] >= from && x[0] <= to) hits.push(i + 2); });
    if (!hits.length) return;
    var keys = t.cancelTab ? ss.getSheetByName(t.cancelTab).getRange('A:A').getDisplayValues().map(function (x) { return x[0]; }) : [];
    hits.forEach(function (r) {
      var w = Math.max(t.last, t.cancel || 0, t.pdf || 0, t.status || 0);
      var d = sh.getRange(r, 1, 1, w).getDisplayValues()[0];
      found.push({ tab: t, row: r, stamp: d[0], id: String(d[2]).trim(), name: d[1], details: d.slice(3, t.last).join(' | '),
                   cancelled: t.cancel ? String(d[t.cancel - 1]).trim() : '', inCancelTab: t.cancelTab ? keys.indexOf(d[0]) > -1 : false,
                   pdf: t.pdf ? d[t.pdf - 1] : '', status: t.status ? d[t.status - 1] : '' });
    });
  });
  return found;
}
function listTestSubmits() {
  requireAdmin_();
  var rows = testSubmitRows_();
  var out = ['TEST SUBMITS ' + TEST_WINDOW_.join(' to ') + ': ' + rows.length + ' rows'];
  rows.forEach(function (x) {
    out.push(x.tab.name + ' row ' + x.row + ' | ' + x.stamp + ' | ID ' + x.id + ' | ' + x.name + ' | ' + x.details +
      (x.tab.cancel ? ' | cancelled: ' + (x.cancelled || 'no') + (x.inCancelTab ? ' (copy in ' + x.tab.cancelTab + ')' : '') : '') +
      (x.tab.pdf ? ' | PDF: ' + (x.pdf ? 'yes' : 'no') : '') + (x.tab.status ? ' | colleague status: ' + (x.status || 'pending') : ''));
  });
  Logger.log(out.join('\n'));
  return out.join('\n');
}

// ===== One-time cleanup of the confirmed test submits (2026-12-03) =====
// confirmed = [[tab, timestamp as shown by listTestSubmits, ID], ...]. Each must match EXACTLY ONE row in the test
// window, else STOPPED with nothing changed. Then: delete those rows (bottom-up per tab), delete their copies in the
// Cancellation tabs, move their PDFs to the Drive trash (recoverable 30 days), and check none remain.
function deleteTestSubmits_(confirmed) {
  requireAdmin_();
  var out = ['DELETE TEST SUBMITS ' + new Date().toISOString()];
  var done = function (msg) { out.push(msg); Logger.log(out.join('\n')); return out.join('\n'); };
  var same = function (x, c) { return x.tab.name === c[0] && x.stamp === c[1] && x.id === String(c[2]); };
  var rows = testSubmitRows_(), picked = [];
  for (var i = 0; i < confirmed.length; i++) {
    var m = rows.filter(function (x) { return same(x, confirmed[i]); });
    if (m.length !== 1) return done('STOPPED: ' + confirmed[i].join(' / ') + ' matched ' + m.length + ' rows (need exactly 1). Nothing changed.');
    picked.push(m[0]);
  }
  var byTab = {};
  picked.forEach(function (x) { (byTab[x.tab.name] = byTab[x.tab.name] || []).push(x.row); });
  Object.keys(byTab).forEach(function (t) {
    var sh = ss.getSheetByName(t);
    byTab[t].sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
  });
  var copies = 0;
  picked.forEach(function (x) {
    if (!x.tab.cancelTab) return;
    var ct = ss.getSheetByName(x.tab.cancelTab);
    var keys = ct.getRange('A:A').getDisplayValues();
    for (var r = keys.length; r >= 1; r--) if (keys[r - 1][0] === x.stamp) { ct.deleteRow(r); copies++; }
  });
  var trashed = 0, failed = [];
  picked.forEach(function (x) {
    var id = x.pdf ? driveId_(x.pdf) : '';
    if (!id) return;
    try { DriveApp.getFileById(id).setTrashed(true); trashed++; } catch (e) { failed.push(x.tab.name + ' ' + x.stamp + ': ' + e); }
  });
  SpreadsheetApp.flush();
  var left = testSubmitRows_().filter(function (x) { return confirmed.some(function (c) { return same(x, c); }); }).length;
  out.push('Rows: ' + picked.map(function (x) { return x.tab.name + ' ' + x.row + ' (' + x.stamp + ')'; }).join(', '));
  if (failed.length) out.push('PDFs NOT trashed: ' + failed.join(' | '));
  return done('DELETED ' + picked.length + ' test rows; Cancellation copies removed: ' + copies + '; PDFs moved to trash: ' + trashed +
              '. Check: ' + left + ' of them remain.');
}
// Confirmed by the user on 2026-12-03 from the listTestSubmits log (all ID 95507 = the user's own tests).
// Confirmed on 2026-12-03 from ID-2026's listTestSubmits log (all ID 95507 = the user's own tests).
var TEST_SUBMITS_CONFIRMED_ = [
  ['Permission', '03/12/2026 04:16:08', '95507'],
  ['Permission', '03/12/2026 04:40:17', '95507'],
  ['SickLeave', '03/12/2026 04:18:11', '95507'],
  ['Vacation', '03/12/2026 04:19:15', '95507'],
  ['Vacation', '03/12/2026 04:41:38', '95507'],
  ['EqrarAwdah', '03/12/2026 04:21:04', '95507'],
  ['WeekendDutyChange', '03/12/2026 04:22:20', '95507']
];
function deleteTestSubmits() { return deleteTestSubmits_(TEST_SUBMITS_CONFIRMED_); }

// Drive file id from a Drive/Docs link (copied from ID 2027), used to trash the test PDFs.
function driveId_(url) {
  url = String(url == null ? '' : url).trim();
  if (!/^https:\/\/(drive|docs)\.google\.com\//.test(url)) return '';
  var m = /\/d\/([\w-]{10,})/.exec(url) || /[?&]id=([\w-]{10,})/.exec(url);
  return m ? m[1] : '';
}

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
