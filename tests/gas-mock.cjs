// A small stand-in for the Google Apps Script runtime, enough to run Code.gs in Node.
// Used by the unit tests and by the local mock server that the browser tests talk to.
const fs = require('fs');
const vm = require('vm');
const crypto = require('crypto');

function a1ToRange(a1, maxRows) {
  // Supports whole-column forms like "A:D" and "I:I".
  const m = /^([A-Z]+):([A-Z]+)$/.exec(a1);
  if (!m) throw new Error('mock getRange: unsupported A1 ' + a1);
  const col = s => s.split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
  return { row: 1, col: col(m[1]), numRows: maxRows, numCols: col(m[2]) - col(m[1]) + 1 };
}

class Range {
  constructor(sheet, row, col, numRows, numCols) { Object.assign(this, { sheet, row, col, numRows, numCols }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const src = this.sheet.rows[this.row - 1 + r] || [];
      const line = [];
      for (let c = 0; c < this.numCols; c++) { const v = src[this.col - 1 + c]; line.push(v === undefined ? '' : v); }
      out.push(line);
    }
    return out;
  }
  setValues(vals) {
    for (let r = 0; r < vals.length; r++) {
      const idx = this.row - 1 + r;
      while (this.sheet.rows.length <= idx) this.sheet.rows.push([]);
      for (let c = 0; c < vals[r].length; c++) this.sheet.rows[idx][this.col - 1 + c] = vals[r][c];
    }
    return this;
  }
  setValue(v) { return this.setValues([[v]]); }
  setFontWeight() { return this; }
  setNumberFormat(f) { this.sheet.formats.push([this.col, this.numCols, f]); return this; }
  setNote(n) { this.sheet.notes.push(n); return this; }
}

class Sheet {
  constructor(name) { this.name = name; this.rows = []; this.formats = []; this.notes = []; this.frozen = 0; }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  getLastRow() {
    for (let i = this.rows.length - 1; i >= 0; i--) if ((this.rows[i] || []).some(v => v !== '' && v != null)) return i + 1;
    return 0;
  }
  getLastColumn() {
    let max = 0;
    for (const row of this.rows) for (let c = (row || []).length - 1; c >= 0; c--) if (row[c] !== '' && row[c] != null) { max = Math.max(max, c + 1); break; }
    return max;
  }
  getRange(a, b, c, d) {
    if (typeof a === 'string') { const r = a1ToRange(a, 1000); return new Range(this, r.row, r.col, r.numRows, r.numCols); }
    return new Range(this, a, b, c == null ? 1 : c, d == null ? 1 : d);
  }
  appendRow(values) { const at = this.getLastRow(); this.rows[at] = Array.from(values); return this; }
  setFrozenRows(n) { this.frozen = n; return this; }
}

class Spreadsheet {
  constructor() { this.sheets = [new Sheet('Sheet1')]; this.tz = 'America/Los_Angeles'; }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  getSheets() { return this.sheets; }
  insertSheet(n) {
    if (this.getSheetByName(n)) throw new Error('A sheet with the name "' + n + '" already exists.');
    const s = new Sheet(n); this.sheets.push(s); return s;
  }
  getSpreadsheetTimeZone() { return this.tz; }
}

class Cache {
  constructor(clock) { this.clock = clock; this.map = new Map(); }
  _live(k) { const e = this.map.get(k); if (!e) return null; if (e.exp <= this.clock.now()) { this.map.delete(k); return null; } return e.v; }
  get(k) { return this._live(k); }
  put(k, v, ttl) {
    if (typeof v !== 'string') throw new Error('mock cache: value must be a string');
    if (Buffer.byteLength(v) > 100 * 1024) throw new Error('Argument too large: value');
    if (ttl > 21600) ttl = 21600;
    this.map.set(k, { v, exp: this.clock.now() + (ttl == null ? 600 : ttl) * 1000 });
  }
  putAll(obj, ttl) { for (const k of Object.keys(obj)) this.put(k, obj[k], ttl); }
  getAll(keys) { const out = {}; for (const k of keys) { const v = this._live(k); if (v != null) out[k] = v; } return out; }
  remove(k) { this.map.delete(k); }
}

function formatDate(date, tz, fmt) {
  const p = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(date)) p[part.type] = part.value;
  return fmt.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day)
    .replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second);
}

/**
 * Loads Code.gs into a sandbox with mock services.
 * Returns { api, ss, cache, clock, logs } where api holds the script's functions.
 */
function loadScript(codePath, opts = {}) {
  let offset = 0;
  const clock = {
    now: () => (opts.fixedNow != null ? opts.fixedNow : Date.now()) + offset,
    advance: ms => { offset += ms; }
  };
  const ss = new Spreadsheet();
  const cache = new Cache(clock);
  const logs = [];
  let lockHeld = false;

  // A Date that follows the mock clock, so "today" and rate-limit windows can be tested.
  const RealDate = Date;
  class MockDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(clock.now()); else super(...args); }
    static now() { return clock.now(); }
  }

  const sandbox = {
    Date: MockDate, Math, JSON, String, Number, Object, Array, RegExp, Error, isFinite, parseInt, parseFloat,
    console: { error: (...a) => logs.push(a.join(' ')), log: (...a) => logs.push(a.join(' ')) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      getUi: () => { throw new Error('no UI in tests'); }
    },
    CacheService: { getScriptCache: () => cache },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => { if (opts.lockBusy) return false; lockHeld = true; return true; },
        releaseLock: () => { lockHeld = false; }
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: text => ({ text, mime: null, setMimeType(m) { this.mime = m; return this; }, getContent() { return this.text; } })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (alg, text) => Array.from(crypto.createHash('sha256').update(String(text), 'utf8').digest()).map(b => (b > 127 ? b - 256 : b)),
      formatDate
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(codePath, 'utf8'), sandbox, { filename: 'Code.gs' });

  const call = (name, ...args) => sandbox[name](...args);
  const get = () => JSON.parse(call('doGet', { parameter: {} }).getContent());
  const post = body => JSON.parse(call('doPost', {
    postData: { contents: typeof body === 'string' ? body : JSON.stringify(body), type: 'text/plain' }
  }).getContent());

  return { sandbox, call, get, post, ss, cache, clock, logs, isLocked: () => lockHeld };
}

module.exports = { loadScript, Sheet, Spreadsheet };
