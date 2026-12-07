/**
 * PDX tire spike map: Google Sheet backend.
 *
 * This script lives inside one Google Sheet. The public map page talks to it:
 *   - GET  returns the list of visible reports as JSON.
 *   - POST adds one report as a new row. Nothing can be edited or deleted from outside.
 *
 * You moderate in the sheet itself:
 *   - "reports" tab: type anything in the "hide" column to take a pin off the map,
 *     or delete the row.
 *   - "settings" tab: pause new reports, hold new reports for review, or show a notice.
 *
 * The line below keeps this script's access limited to this one spreadsheet.
 * @OnlyCurrentDoc
 */

// ---- Things you can change -------------------------------------------------

var TZ = 'America/Los_Angeles';

// Reports dated before this day are refused.
var EARLIEST_DATE = '2026-10-01';

// Pins outside this box (the Portland metro area) are refused.
var BOUNDS = { minLat: 45.20, maxLat: 45.75, minLng: -123.20, maxLng: -122.10 };

var LIMITS = {
  perDevicePerHour: 6,   // one phone or browser
  perDevicePerDay: 20,
  allPer10Min: 80,       // everyone together; a brake on floods
  maxRows: 20000
};

// How long the public list is remembered before the sheet is read again.
// Hiding or deleting a row shows up on the map within about this many seconds.
var LIST_CACHE_SECONDS = 20;

// Flat-tire pins snap to a grid of roughly half a block (about 55 m),
// so nobody's exact stopping place is published.
var FLAT_GRID = { lat: 0.0005, lng: 0.0007 };

// ---- Names used in the sheet -------------------------------------------------

var SHEET_REPORTS = 'reports';
var SHEET_SETTINGS = 'settings';
var HEADERS = ['id', 'received_at', 'type', 'date', 'time_of_day', 'still_there', 'lat', 'lng', 'device', 'hide'];

var TYPE_WORDS = { s: 'spikes_seen', f: 'flat_tire' };
var TOD_WORDS = { m: 'morning', a: 'afternoon', e: 'evening', n: 'night' };
var STILL_WORDS = { y: 'yes', n: 'no' };

var DEFAULT_SETTINGS = [
  ['accepting_reports', 'yes', 'Change to no to pause new reports. Existing pins stay on the map.'],
  ['hold_new_reports', 'no', 'Change to yes to keep new reports off the map until you clear their hide cell.'],
  ['notice', '', 'Text here shows in a banner on the map. Leave it blank for no banner.']
];

// ---- Web entry points --------------------------------------------------------

function doGet(e) {
  try {
    return json_(getListJson_());
  } catch (err) {
    console.error('doGet failed: ' + (err && err.stack || err));
    return fail_('server', 'The reports could not be loaded. Try again in a minute.');
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var body = (e && e.postData && e.postData.contents) || '';
    if (!body || body.length > 2000) return fail_('invalid', 'That report could not be read.');

    var data;
    try { data = JSON.parse(body); } catch (parseErr) { data = null; }
    if (!data || typeof data !== 'object') return fail_('invalid', 'That report could not be read.');

    // A hidden form field that people never fill in. Bots often do.
    if (data.website) return json_(JSON.stringify({ ok: true, id: 'r000000' }));

    var r = validate_(data);
    if (r.error) return fail_('invalid', r.error);

    locked = lock.tryLock(10000);
    if (!locked) return fail_('busy', 'The map is busy. Try again in a minute.');

    var sheets = ensureSheets_();
    var settings = readSettings_(sheets.settings);
    if (!settings.accepting) return fail_('closed', 'New reports are paused right now.');

    var cache = CacheService.getScriptCache();
    var deviceHash = 'd' + digest_(r.device).slice(0, 10);

    // The same report sent twice (a retry, a double tap) is added once.
    var dupKey = 'dup:' + digest_([deviceHash, r.type, r.date, r.lat, r.lng].join('|')).slice(0, 24);
    var earlier = cache.get(dupKey);
    if (earlier) return json_(JSON.stringify({ ok: true, id: earlier, duplicate: true }));

    var now = Date.now();
    var hourKey = 'h:' + deviceHash + ':' + Math.floor(now / 3600000);
    var dayKey = 'y:' + deviceHash + ':' + Math.floor(now / 86400000);
    var allKey = 'all:' + Math.floor(now / 600000);
    if (count_(cache, hourKey) >= LIMITS.perDevicePerHour || count_(cache, dayKey) >= LIMITS.perDevicePerDay) {
      return fail_('rate', 'That is a lot of reports from one phone. Try again later.');
    }
    if (count_(cache, allKey) >= LIMITS.allPer10Min) {
      return fail_('busy', 'Lots of reports are coming in. Try again in a few minutes.');
    }

    var sheet = sheets.reports;
    if (sheet.getLastRow() - 1 >= LIMITS.maxRows) return fail_('closed', 'The map is full. New reports are paused.');

    var id = newId_();
    var row = {
      id: id,
      received_at: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'),
      type: TYPE_WORDS[r.type],
      date: r.date,
      time_of_day: TOD_WORDS[r.tod] || '',
      still_there: STILL_WORDS[r.still] || '',
      lat: r.lat,
      lng: r.lng,
      device: deviceHash,
      hide: settings.hold ? 'pending' : ''
    };
    var cols = headerMap_(sheet);
    var values = [];
    for (var c = 0; c < cols.width; c++) values.push('');
    for (var name in row) {
      if (row.hasOwnProperty(name) && cols.index[name] != null) values[cols.index[name]] = row[name];
    }
    sheet.appendRow(values);

    cache.put(dupKey, id, 21600);
    cache.put(hourKey, String(count_(cache, hourKey) + 1), 3700);
    cache.put(dayKey, String(count_(cache, dayKey) + 1), 21600);
    cache.put(allKey, String(count_(cache, allKey) + 1), 700);
    cache.remove('list:n');

    return json_(JSON.stringify({
      ok: true,
      id: id,
      held: settings.hold,
      report: [id, r.type, r.date, r.tod, r.still, r.lat, r.lng]
    }));
  } catch (err) {
    console.error('doPost failed: ' + (err && err.stack || err));
    return fail_('server', 'Something went wrong on our end. Try again in a minute.');
  } finally {
    if (locked) { try { lock.releaseLock(); } catch (releaseErr) {} }
  }
}

// ---- Sheet menu (shows up after you reload the spreadsheet) ------------------

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Spike map')
      .addItem('Set up the tabs', 'setup')
      .addItem('Refresh the map now', 'refreshMapNow')
      .addToUi();
  } catch (err) {}
}

/** Run this once from the script editor, or from the Spike map menu. Safe to run again. */
function setup() {
  ensureSheets_();
  CacheService.getScriptCache().remove('list:n');
}

/** Makes sheet edits show on the map right away instead of after a few seconds. */
function refreshMapNow() {
  CacheService.getScriptCache().remove('list:n');
}

// ---- The public list ---------------------------------------------------------

function getListJson_() {
  var cache = CacheService.getScriptCache();
  var cached = cacheGetBig_(cache, 'list');
  if (cached) return cached;

  var sheets = ensureSheets_();
  var settings = readSettings_(sheets.settings);
  var sheet = sheets.reports;
  var lastRow = sheet.getLastRow();
  var reports = [];

  if (lastRow > 1) {
    var cols = headerMap_(sheet);
    var ix = cols.index;
    var rows = sheet.getRange(2, 1, lastRow - 1, cols.width).getValues();
    var ssTz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || TZ;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (String(row[ix.hide] == null ? '' : row[ix.hide]).replace(/\s+/g, '') !== '') continue;

      var type = codeFor_(TYPE_WORDS, row[ix.type]);
      if (!type) continue;

      var lat = Number(row[ix.lat]);
      var lng = Number(row[ix.lng]);
      if (row[ix.lat] === '' || row[ix.lng] === '' || !isFinite(lat) || !isFinite(lng)) continue;
      if (lat < BOUNDS.minLat || lat > BOUNDS.maxLat || lng < BOUNDS.minLng || lng > BOUNDS.maxLng) continue;

      var date = row[ix.date];
      if (Object.prototype.toString.call(date) === '[object Date]') {
        date = Utilities.formatDate(date, ssTz, 'yyyy-MM-dd');
      } else {
        date = String(date).replace(/^'/, '').trim();
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;

      var id = String(row[ix.id] || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || ('row' + (i + 2));
      reports.push([
        id,
        type,
        date,
        codeFor_(TOD_WORDS, row[ix.time_of_day]),
        type === 's' ? codeFor_(STILL_WORDS, row[ix.still_there]) : '',
        Math.round(lat * 1e5) / 1e5,
        Math.round(lng * 1e5) / 1e5
      ]);
    }
  }

  var out = JSON.stringify({
    ok: true,
    v: 1,
    today: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'),
    accepting: settings.accepting && (lastRow - 1) < LIMITS.maxRows,
    notice: settings.notice,
    reports: reports
  });
  try { cachePutBig_(cache, 'list', out, LIST_CACHE_SECONDS); } catch (cacheErr) {}
  return out;
}

// ---- Checking an incoming report ---------------------------------------------

function validate_(d) {
  var type = (d.type === 's' || d.type === 'f') ? d.type : '';
  if (!type) return { error: 'Choose what happened.' };

  var lat = Number(d.lat);
  var lng = Number(d.lng);
  if (d.lat == null || d.lng == null || d.lat === '' || d.lng === '' || !isFinite(lat) || !isFinite(lng)) {
    return { error: 'That spot could not be read. Set it again.' };
  }
  if (lat < BOUNDS.minLat || lat > BOUNDS.maxLat || lng < BOUNDS.minLng || lng > BOUNDS.maxLng) {
    return { error: 'That spot is outside the Portland area.' };
  }

  var date = String(d.date == null ? '' : d.date);
  if (!isRealDate_(date)) return { error: 'Choose a date.' };
  if (date > Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd')) return { error: 'That date is in the future.' };
  if (date < EARLIEST_DATE) return { error: 'That date is too far back for this map.' };

  if (type === 'f') {
    lat = Math.round(lat / FLAT_GRID.lat) * FLAT_GRID.lat;
    lng = Math.round(lng / FLAT_GRID.lng) * FLAT_GRID.lng;
  }

  var device = String(d.device == null ? '' : d.device).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
  if (device.length < 8) device = 'unknown-device';

  return {
    type: type,
    lat: Math.round(lat * 1e5) / 1e5,
    lng: Math.round(lng * 1e5) / 1e5,
    date: date,
    tod: (typeof d.tod === 'string' && TOD_WORDS.hasOwnProperty(d.tod)) ? d.tod : '',
    still: (type === 's' && typeof d.still === 'string' && STILL_WORDS.hasOwnProperty(d.still)) ? d.still : '',
    device: device
  };
}

function isRealDate_(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  var y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
  var dt = new Date(Date.UTC(y, mo - 1, day));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === day;
}

// ---- Sheet plumbing ------------------------------------------------------------

function ensureSheets_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var reports = ss.getSheetByName(SHEET_REPORTS);
  var settings = ss.getSheetByName(SHEET_SETTINGS);
  if (reports && settings && reports.getLastRow() >= 1) return { reports: reports, settings: settings };

  if (!reports) {
    var first = ss.getSheets()[0];
    if (first && first.getLastRow() === 0 && /^Sheet ?1$/i.test(first.getName())) {
      first.setName(SHEET_REPORTS);
      reports = first;
    } else {
      reports = ss.insertSheet(SHEET_REPORTS);
    }
  }
  if (reports.getLastRow() === 0) {
    reports.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    reports.setFrozenRows(1);
    // Keep ids, timestamps, dates and device codes as plain text so Sheets never reinterprets them.
    reports.getRange('A:D').setNumberFormat('@');
    reports.getRange('I:I').setNumberFormat('@');
    reports.getRange('G:H').setNumberFormat('0.00000');
    reports.getRange(1, HEADERS.length).setNote('Type anything in this column to hide a pin. Clear the cell to show it again. Changes reach the map in under a minute.');
  }

  if (!settings) {
    settings = ss.insertSheet(SHEET_SETTINGS);
    var rows = [['setting', 'value', 'what it does']].concat(DEFAULT_SETTINGS);
    settings.getRange(1, 1, rows.length, 3).setValues(rows);
    settings.getRange(1, 1, 1, 3).setFontWeight('bold');
    settings.setFrozenRows(1);
    settings.getRange('B:B').setNumberFormat('@');
  }
  return { reports: reports, settings: settings };
}

function headerMap_(sheet) {
  var width = Math.max(sheet.getLastColumn(), HEADERS.length);
  var names = sheet.getRange(1, 1, 1, width).getValues()[0];
  var index = {};
  for (var i = 0; i < names.length; i++) {
    var key = String(names[i]).trim().toLowerCase();
    if (key && index[key] == null) index[key] = i;
  }
  for (var h = 0; h < HEADERS.length; h++) {
    if (index[HEADERS[h]] == null) throw new Error('The reports tab is missing its "' + HEADERS[h] + '" column heading.');
  }
  return { index: index, width: width };
}

function readSettings_(sheet) {
  var out = { accepting: true, hold: false, notice: '' };
  var last = sheet.getLastRow();
  if (last < 2) return out;
  var rows = sheet.getRange(2, 1, last - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) {
    var key = String(rows[i][0]).trim().toLowerCase();
    var raw = rows[i][1];
    var val = String(raw == null ? '' : raw).trim();
    var word = raw === true ? 'yes' : raw === false ? 'no' : val.toLowerCase();
    if (key === 'accepting_reports') out.accepting = !/^(no|n|false|off|0|paused?|stop)$/.test(word);
    else if (key === 'hold_new_reports') out.hold = /^(yes|y|true|on|1)$/.test(word);
    else if (key === 'notice') out.notice = val.slice(0, 280);
  }
  return out;
}

function codeFor_(words, value) {
  var v = String(value == null ? '' : value).trim().toLowerCase();
  if (!v) return '';
  for (var code in words) {
    if (words.hasOwnProperty(code) && (words[code] === v || code === v)) return code;
  }
  return '';
}

// ---- Small helpers ---------------------------------------------------------------

function json_(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

function fail_(code, message) {
  return json_(JSON.stringify({ ok: false, error: code, message: message }));
}

function count_(cache, key) {
  return Number(cache.get(key)) || 0;
}

function newId_() {
  var s = '';
  while (s.length < 6) s += Math.random().toString(36).slice(2);
  return 'r' + s.slice(0, 6);
}

function digest_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text));
  var hex = '';
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i];
    if (b < 0) b += 256;
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

// The cache holds at most 100 KB per entry, so a long list is stored in pieces.
function cachePutBig_(cache, key, text, seconds) {
  var size = 60000;
  var n = Math.ceil(text.length / size) || 1;
  var entries = {};
  for (var i = 0; i < n; i++) entries[key + ':' + i] = text.substr(i * size, size);
  entries[key + ':n'] = String(n);
  cache.putAll(entries, seconds);
}

function cacheGetBig_(cache, key) {
  var n = Number(cache.get(key + ':n'));
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(key + ':' + i);
  var got = cache.getAll(keys);
  var parts = [];
  for (var j = 0; j < n; j++) {
    var piece = got[key + ':' + j];
    if (piece == null) return null;
    parts.push(piece);
  }
  return parts.join('');
}
