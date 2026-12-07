const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadScript } = require('./gas-mock.cjs');

const CODE = path.join(__dirname, '..', 'google-apps-script', 'Code.gs');
const NOW = Date.parse('2026-12-06T20:00:00-08:00'); // Sunday evening, Pacific
const fresh = (opts = {}) => loadScript(CODE, { fixedNow: NOW, ...opts });

const saw = (over = {}) => ({ type: 's', lat: 45.548012, lng: -122.661498, date: '2026-12-05', tod: 'e', still: 'y', device: 'abcdef1234567890', ...over });
const flat = (over = {}) => ({ type: 'f', lat: 45.55911, lng: -122.66177, date: '2026-12-06', tod: '', device: 'abcdef1234567890', ...over });
const rows = env => env.ss.getSheetByName('reports').rows;

test('setup builds both tabs and reuses the empty first sheet', () => {
  const env = fresh();
  env.call('setup');
  const names = env.ss.getSheets().map(s => s.getName());
  assert.deepEqual(names, ['reports', 'settings']);
  assert.deepEqual(rows(env)[0], ['id', 'received_at', 'type', 'date', 'time_of_day', 'still_there', 'lat', 'lng', 'device', 'hide']);
  const settings = env.ss.getSheetByName('settings').rows;
  assert.equal(settings[1][0], 'accepting_reports');
  assert.equal(settings[1][1], 'yes');
  assert.equal(settings.length, 4);
  env.call('setup'); // safe to run twice
  assert.equal(env.ss.getSheets().length, 2);
});

test('an existing non-empty first sheet is left alone', () => {
  const env = fresh();
  env.ss.getSheets()[0].rows.push(['my own notes']);
  env.call('setup');
  assert.deepEqual(env.ss.getSheets().map(s => s.getName()), ['Sheet1', 'reports', 'settings']);
});

test('empty list', () => {
  const env = fresh();
  const out = env.get();
  assert.equal(out.ok, true);
  assert.equal(out.today, '2026-12-06');
  assert.equal(out.accepting, true);
  assert.equal(out.notice, '');
  assert.deepEqual(out.reports, []);
});

test('a sighting is stored in words and listed in codes', () => {
  const env = fresh();
  const res = env.post(saw());
  assert.equal(res.ok, true);
  assert.match(res.id, /^r[a-z0-9]{6}$/);
  assert.equal(res.held, false);
  assert.deepEqual(res.report, [res.id, 's', '2026-12-05', 'e', 'y', 45.54801, -122.6615]);
  const row = rows(env)[1];
  assert.equal(row[0], res.id);
  assert.equal(row[1], '2026-12-06 20:00:00');
  assert.deepEqual(row.slice(2, 8), ['spikes_seen', '2026-12-05', 'evening', 'yes', 45.54801, -122.6615]);
  assert.match(row[8], /^d[0-9a-f]{10}$/);
  assert.equal(row[9], '');
  assert.equal(env.isLocked(), false);
  const list = env.get();
  assert.deepEqual(list.reports, [[res.id, 's', '2026-12-05', 'e', 'y', 45.54801, -122.6615]]);
});

test('a flat tire snaps to the half-block grid and never carries still_there', () => {
  const env = fresh();
  const res = env.post(flat({ still: 'y', tod: 'm' }));
  assert.equal(res.ok, true);
  const [, type, , tod, still, lat, lng] = res.report;
  assert.equal(type, 'f');
  assert.equal(tod, 'm');
  assert.equal(still, '');
  assert.ok(Math.abs(lat / 0.0005 - Math.round(lat / 0.0005)) < 1e-6, 'lat on grid: ' + lat);
  assert.ok(Math.abs(lng / 0.0007 - Math.round(lng / 0.0007)) < 0.02, 'lng on grid: ' + lng);
  assert.ok(Math.abs(lat - 45.55911) <= 0.00026 && Math.abs(lng - -122.66177) <= 0.00036);
  assert.equal(rows(env)[1][5], '');
});

test('bad input is refused with a readable message and nothing is stored', () => {
  const env = fresh();
  const cases = [
    [saw({ type: 'x' }), /what happened/],
    [saw({ type: undefined }), /what happened/],
    [saw({ lat: 47.6 }), /outside the Portland area/],
    [saw({ lng: -121.0 }), /outside the Portland area/],
    [saw({ lat: null }), /spot/],
    [saw({ lat: 'north' }), /spot/],
    [saw({ date: '2026-12-07' }), /future/],
    [saw({ date: '2026-09-30' }), /too far back/],
    [saw({ date: '2026-02-30' }), /date/],
    [saw({ date: '12/05/2026' }), /date/],
    [saw({ date: undefined }), /date/]
  ];
  for (const [body, re] of cases) {
    const res = env.post(body);
    assert.equal(res.ok, false, JSON.stringify(body));
    assert.equal(res.error, 'invalid');
    assert.match(res.message, re);
  }
  assert.equal(env.post('not json').error, 'invalid');
  assert.equal(env.post('[]').ok, false);
  assert.equal(env.post('null').error, 'invalid');
  assert.equal(env.post(JSON.stringify({ ...saw(), pad: 'x'.repeat(3000) })).error, 'invalid');
  assert.equal(env.ss.getSheetByName('reports'), null, 'no tab was even created');
});

test('unknown time of day and still values fall back to blank', () => {
  const env = fresh();
  const res = env.post(saw({ tod: 'zz', still: ['y'] }));
  assert.deepEqual(res.report.slice(3, 5), ['', '']);
  const res2 = env.post(saw({ lat: 45.5001, tod: ['m'], still: 'n' }));
  assert.deepEqual(res2.report.slice(3, 5), ['', 'n']);
});

test('the honeypot swallows bots quietly', () => {
  const env = fresh();
  const res = env.post(saw({ website: 'http://spam.example' }));
  assert.equal(res.ok, true);
  assert.equal(env.ss.getSheetByName('reports'), null);
});

test('the same report twice is stored once', () => {
  const env = fresh();
  const a = env.post(saw());
  const b = env.post(saw());
  assert.equal(b.ok, true);
  assert.equal(b.duplicate, true);
  assert.equal(b.id, a.id);
  assert.equal(rows(env).length, 2);
});

test('per-device hourly limit, then recovery', () => {
  const env = fresh();
  for (let i = 0; i < 6; i++) assert.equal(env.post(saw({ lat: 45.5 + i * 0.001 })).ok, true, 'post ' + i);
  const blocked = env.post(saw({ lat: 45.52 }));
  assert.equal(blocked.error, 'rate');
  assert.equal(env.post(saw({ lat: 45.52, device: 'another-device-0001' })).ok, true, 'other devices are unaffected');
  env.clock.advance(61 * 60 * 1000);
  assert.equal(env.post(saw({ lat: 45.52 })).ok, true);
});

test('per-device daily limit', () => {
  const env = fresh({ fixedNow: Date.parse('2026-12-06T01:00:00-08:00') });
  let ok = 0;
  for (let hour = 0; hour < 5; hour++) {
    for (let i = 0; i < 6; i++) if (env.post(saw({ lat: 45.4 + hour * 0.01 + i * 0.001 })).ok) ok++;
    env.clock.advance(61 * 60 * 1000);
  }
  assert.equal(ok, 20);
});

test('global flood brake', () => {
  const env = fresh();
  for (let i = 0; i < 80; i++) {
    const res = env.post(saw({ lat: 45.3 + i * 0.001, device: 'device-number-' + String(i).padStart(4, '0') }));
    assert.equal(res.ok, true, 'post ' + i);
  }
  assert.equal(env.post(saw({ lat: 45.7, device: 'device-number-9999' })).error, 'busy');
  env.clock.advance(10 * 60 * 1000 + 1000);
  assert.equal(env.post(saw({ lat: 45.7, device: 'device-number-9999' })).ok, true);
});

test('devices without a usable id share one bucket', () => {
  const env = fresh();
  for (let i = 0; i < 6; i++) assert.equal(env.post(saw({ lat: 45.5 + i * 0.001, device: i % 2 ? '' : undefined })).ok, true);
  assert.equal(env.post(saw({ lat: 45.6, device: 'x' })).error, 'rate');
});

test('pausing new reports', () => {
  const env = fresh();
  env.call('setup');
  env.ss.getSheetByName('settings').rows[1][1] = 'no';
  const res = env.post(saw());
  assert.equal(res.error, 'closed');
  assert.equal(env.get().accepting, false);
  assert.equal(rows(env).length, 1);
});

test('holding new reports for review', () => {
  const env = fresh();
  env.call('setup');
  env.ss.getSheetByName('settings').rows[2][1] = 'YES';
  const res = env.post(saw());
  assert.equal(res.ok, true);
  assert.equal(res.held, true);
  assert.equal(rows(env)[1][9], 'pending');
  assert.deepEqual(env.get().reports, []);
  rows(env)[1][9] = '';
  env.call('refreshMapNow');
  assert.equal(env.get().reports.length, 1);
});

test('hide column, deleted rows, and the cache window', () => {
  const env = fresh();
  const a = env.post(saw());
  const b = env.post(flat());
  assert.equal(env.get().reports.length, 2);
  rows(env)[1][9] = 'x';
  assert.equal(env.get().reports.length, 2, 'still cached');
  env.clock.advance(21 * 1000);
  const after = env.get().reports;
  assert.equal(after.length, 1);
  assert.equal(after[0][0], b.id);
  rows(env)[1][9] = '   ';
  env.call('refreshMapNow');
  assert.equal(env.get().reports.length, 2, 'whitespace does not hide');
  rows(env).splice(1, 1);
  env.call('refreshMapNow');
  assert.deepEqual(env.get().reports.map(r => r[0]), [b.id]);
  assert.ok(a.id !== b.id);
});

test('a new post refreshes the cached list immediately', () => {
  const env = fresh();
  env.post(saw());
  assert.equal(env.get().reports.length, 1);
  env.post(flat());
  assert.equal(env.get().reports.length, 2);
});

test('notice text passes through and is capped', () => {
  const env = fresh();
  env.call('setup');
  env.ss.getSheetByName('settings').rows[3][1] = '<b>Heads up</b> ' + 'y'.repeat(400);
  const out = env.get();
  assert.equal(out.notice.length, 280);
  assert.ok(out.notice.startsWith('<b>Heads up</b>'), 'returned as plain text; the page must not treat it as HTML');
});

test('rows the owner typed or broke are skipped, and date cells may be real dates', () => {
  const env = fresh();
  env.post(saw());
  const sheet = rows(env);
  sheet.push(['note to self', '', '', '', '', '', '', '', '', '']);
  sheet.push(['r111111', '', 'flat_tire', new Date(2026, 11, 4), 'Morning', '', 45.5, -122.6, 'dabc', '']);
  sheet.push(['r222222', '', 'flat_tire', '2026-12-04', '', '', 'abc', -122.6, 'dabc', '']);
  sheet.push(['r333333', '', 'spikes_seen', '2026-12-04', '', 'NO', 99, -122.6, 'dabc', '']);
  sheet.push(['', '', 'spikes_seen', '2026-12-03', '', 'no', 45.51, -122.61, 'dabc', '']);
  env.call('refreshMapNow');
  const out = env.get().reports;
  assert.equal(out.length, 3);
  assert.deepEqual(out[1], ['r111111', 'f', '2026-12-04', 'm', '', 45.5, -122.6]);
  assert.deepEqual(out[2], ['row7', 's', '2026-12-03', '', 'n', 45.51, -122.61]);
});

test('reordered and extra columns still work', () => {
  const env = fresh();
  env.call('setup');
  const sheet = env.ss.getSheetByName('reports');
  sheet.rows[0] = ['my notes', 'hide', 'id', 'received_at', 'type', 'date', 'time_of_day', 'still_there', 'lat', 'lng', 'device'];
  const res = env.post(saw());
  assert.equal(res.ok, true);
  const row = sheet.rows[1];
  assert.equal(row[0], '');
  assert.equal(row[1], '');
  assert.equal(row[2], res.id);
  assert.equal(row[8], 45.54801);
  assert.equal(env.get().reports.length, 1);
  sheet.rows[0][2] = 'identifier';
  env.call('refreshMapNow');
  const broken = env.get();
  assert.equal(broken.ok, false);
  assert.equal(broken.error, 'server');
  assert.ok(env.logs.some(l => /missing its "id" column/.test(l)));
});

test('a long list survives the cache in pieces', () => {
  const env = fresh();
  env.call('setup');
  const sheet = rows(env);
  for (let i = 0; i < 6000; i++) {
    sheet.push(['r' + String(i).padStart(6, '0'), '', i % 3 ? 'flat_tire' : 'spikes_seen', '2026-12-0' + (1 + (i % 6)), '', '', 45.45 + (i % 500) * 0.0005, -122.75 + (i % 400) * 0.0007, 'dabc', '']);
  }
  const first = env.call('doGet', {}).getContent();
  assert.ok(first.length > 200000, 'big enough to need several pieces: ' + first.length);
  assert.equal(JSON.parse(first).reports.length, 6000);
  sheet.push(['r999999', '', 'flat_tire', '2026-12-06', '', '', 45.5, -122.6, 'dabc', '']);
  const second = env.call('doGet', {}).getContent();
  assert.equal(second, first, 'served from the cache');
  env.clock.advance(21000);
  assert.equal(JSON.parse(env.call('doGet', {}).getContent()).reports.length, 6001);
});

test('a full sheet stops taking reports', () => {
  const env = fresh();
  env.call('setup');
  const sheet = rows(env);
  for (let i = 0; i < 20000; i++) sheet.push(['r' + i, '', 'flat_tire', '2026-12-01', '', '', 45.5, -122.6, 'd', 'x']);
  assert.equal(env.post(saw()).error, 'closed');
  assert.equal(env.get().accepting, false);
});

test('a busy lock asks the sender to retry', () => {
  const env = fresh({ lockBusy: true });
  assert.equal(env.post(saw()).error, 'busy');
});
