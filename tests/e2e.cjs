// Drives the real page in a phone-sized Chrome against the local stand-in server.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { createServer, mapTile } = require('./server.cjs');

const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' };
const tiles = { plain: mapTile(0, 1, 0), park: mapTile(0, 0, 0) };

const pacific = offsetDays => {
  const now = new Date(Date.now() - offsetDays * 86400000);
  const p = {};
  for (const part of new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
};

const results = [];
async function step(name, fn) {
  try { await fn(); results.push(['ok', name]); console.log('  ok   ' + name); }
  catch (err) { results.push(['FAIL', name, err]); console.log('  FAIL ' + name + '\n       ' + String(err && err.stack || err).split('\n').slice(0, 6).join('\n       ')); }
}

async function newPage(browser, base, opts = {}) {
  const context = await browser.newContext({
    ...(opts.device || PHONE),
    geolocation: { latitude: 45.5581, longitude: -122.6612 }, permissions: opts.noGeo ? ['clipboard-read', 'clipboard-write'] : ['geolocation', 'clipboard-read', 'clipboard-write'],
    reducedMotion: opts.motion ? 'no-preference' : 'reduce', acceptDownloads: true, locale: 'en-US', timezoneId: opts.tz || 'America/Los_Angeles'
  });
  const page = await context.newPage();
  const problems = [];
  const external = [];
  page.on('pageerror', e => problems.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') problems.push('console: ' + m.text()); });

  await context.route('https://tile.openstreetmap.org/**', route => {
    if (opts.tilesDown) return route.abort();
    const m = /\/(\d+)\/(\d+)\/(\d+)\.png/.exec(route.request().url());
    const key = m && (Number(m[2]) + Number(m[3])) % 5 === 0 ? 'park' : 'plain';
    route.fulfill({ status: 200, contentType: 'image/png', body: tiles[key] });
  });
  await context.route('https://www.portlandmaps.com/**', route => {
    const url = new URL(route.request().url());
    external.push(url.pathname.split('/').pop() + '?' + url.searchParams.toString());
    if (opts.geocoderDown) return route.abort();
    const cb = url.searchParams.get('callback');
    const json = body => {
      if (cb) return route.fulfill({ status: 200, contentType: 'text/javascript', body: cb + '(' + JSON.stringify(body) + ');' });
      // A fulfilled mock response skips the browser's cross-site check, so a refusal is simulated by failing the request.
      if (opts.noCors) return route.abort('accessdenied');
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
    };
    if (url.pathname.endsWith('/tile') || /\/tile\/\d+/.test(url.pathname)) return route.fulfill({ status: 200, contentType: 'image/png', body: tiles.park });
    if (url.pathname.endsWith('/suggest')) {
      const text = (url.searchParams.get('text') || '').toLowerCase();
      if (text.includes('15th')) return json({ suggestions: [{ text: 'NE 15TH AVE & NE ALBERTA ST, Portland, 97211', magicKey: 'MK-15-ALBERTA', isCollection: false }] });
      if (text.includes('grand')) return json({ suggestions: [
        { text: 'NE GRAND AVE & E BURNSIDE ST, Portland, 97232', magicKey: 'MK-NE-GRAND', isCollection: false },
        { text: 'SE GRAND AVE & E BURNSIDE ST, Portland, 97214', magicKey: 'MK-SE-GRAND', isCollection: false }] });
      if (text.includes('3400')) return json({ suggestions: [{ text: '3400 NE MLK BLVD, Portland, 97212', magicKey: 'MK-3400', isCollection: false }] });
      if (text.includes('<img')) return json({ suggestions: [{ text: '<img src=x onerror="window.__xss=1"> & NE <b>BOLD</b> ST, Portland', magicKey: 'MK-X', isCollection: false }] });
      return json({ suggestions: [] });
    }
    if (url.pathname.endsWith('/findAddressCandidates')) {
      const key = url.searchParams.get('magicKey');
      const single = url.searchParams.get('SingleLine') || '';
      if (key === 'MK-15-ALBERTA') return json({ candidates: [{ address: single, location: { x: -122.65052, y: 45.55905 }, score: 100 }] });
      if (key === 'MK-NE-GRAND' || key === 'MK-SE-GRAND') return json({ candidates: [{ address: single, location: { x: -122.66067, y: 45.52298 }, score: 100 }] });
      if (key === 'MK-3400') return json({ candidates: [] }); // forces the no-key retry below
      if (!key && /3400 NE MLK/i.test(single)) return json({ candidates: [{ address: single, location: { x: -122.66152, y: 45.54796 }, score: 100 }] });
      return json({ spatialReference: { wkid: 4326 }, candidates: [] });
    }
    return route.abort();
  });
  await context.route('https://nominatim.openstreetmap.org/**', route => {
    const url = new URL(route.request().url());
    external.push('nominatim?' + url.searchParams.get('q'));
    const q = (url.searchParams.get('q') || '').toLowerCase();
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify(q.includes('pittock') ? [{ lat: '45.5252', lon: '-122.7163', display_name: 'Pittock Mansion' }] : []) });
  });

  await page.goto(base + '/' + (opts.query || ''), { waitUntil: 'load' });
  await page.waitForFunction(() => window.__spikeMap && document.fonts && document.fonts.status === 'loaded');
  return { context, page, problems, external };
}

const info = page => page.evaluate(() => {
  const m = window.__spikeMap, pin = m.pinLatLng(), centre = m.map.getCenter();
  // Flat tires are drawn on a canvas, so they are counted from the map's layers: one ring per spot, each knowing how many reports it holds.
  let rings = 0, ringReports = 0;
  m.map.eachLayer(l => { if (l instanceof window.L.CircleMarker && l.options.interactive !== false && l._count) { rings++; ringReports += l._count; } });
  return { zoom: m.map.getZoom(), pin: [pin.lat, pin.lng], view: m.state.view, shown: m.state.shown, reports: m.state.reports.length,
    signs: document.querySelectorAll('.sign-icon').length, rings, ringReports,
    signFade: [...new Set([...document.querySelectorAll('.sign-icon')].map(e => Number(e.style.opacity || 1)))].sort(),
    count: document.querySelector('#count').textContent, centre: [centre.lat, centre.lng],
    insets: m.state.insets, pinPx: m.state.pin };
});
// Where a spot on the ground sits on screen, and whether that is inside the part of the map the panel and search bar leave open.
const onScreen = (page, lat, lng) => page.evaluate(([lat, lng]) => {
  const m = window.__spikeMap, p = m.map.latLngToContainerPoint([lat, lng]), size = m.map.getSize(), ins = m.state.insets;
  return { x: p.x, y: p.y, open: p.x >= ins.left + 24 && p.x <= size.x - 24 && p.y >= ins.top + 24 && p.y <= size.y - ins.bottom - 24 };
}, [lat, lng]);
// The chart, read back from the page: one height per bar as a percent of the plot (0 where a day has no bar).
const chart = page => page.evaluate(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const cols = [...document.querySelectorAll('.trend-col')];
  const panel = document.querySelector('#panel');
  return {
    gone: getComputedStyle(document.querySelector('#trend')).display === 'none',
    title: document.querySelector('#trendTitle').textContent,
    note: document.querySelector('#trendNote').textContent,
    label: document.querySelector('#trendBody').getAttribute('aria-label'),
    heights: cols.map(c => c.firstElementChild ? Math.round(parseFloat(c.firstElementChild.style.height)) : 0),
    on: cols.map((c, i) => c.classList.contains('on') ? i : -1).filter(i => i >= 0),
    // The picked bar, the pill that names it (null while it is out of sight), and how many bars have stepped back.
    held: cols.map((c, i) => c.classList.contains('held') ? i : -1).filter(i => i >= 0),
    pill: (b => b.hidden || b.classList.contains('tucked') ? null : b.textContent)(document.querySelector('#trendOnly')),
    pillLabel: document.querySelector('#trendOnly').getAttribute('aria-label'),
    dimmed: [...document.querySelectorAll('.trend-bar')].filter(b => getComputedStyle(b).opacity !== '1').length,
    barWidths: [...new Set([...document.querySelectorAll('.trend-bar')].map(b => b.getBoundingClientRect().width))],
    plot: box(document.querySelector('#trendPlot')),
    body: box(document.querySelector('#trendBody')),
    labels: [...document.querySelectorAll('#trendAxis span')].map(s => Object.assign({ text: s.textContent }, box(s))),
    table: [...document.querySelectorAll('#trendTable tbody tr')].map(r => [r.cells[0].textContent, r.cells[1].textContent]),
    tableButtons: [...document.querySelectorAll('#trendTable tbody button')].map(b => [b.textContent, b.getAttribute('aria-pressed'), b.tabIndex]),
    tableShown: !document.querySelector('#trendTable').hidden,
    panelOverflow: panel.scrollHeight - panel.clientHeight
  };
});
// Bars expected from a list of [days ago, reports] pairs, for a chart that is `days` bars wide and tops out at `top`.
const bars = (days, top, pairs) => { const out = new Array(days).fill(0); for (const [ago, n] of pairs) out[days - 1 - ago] = Math.round(n / top * 100); return out; };
const utcDay = offsetDays => new Date(pacific(offsetDays) + 'T00:00:00Z');
const nice = offsetDays => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(utcDay(offsetDays));
const short = offsetDays => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(utcDay(offsetDays));
const labelsFit = c => {
  const sorted = c.labels.slice().sort((a, b) => a.left - b.left);
  sorted.forEach((l, i) => {
    assert.ok(l.left >= c.plot.left - 0.5 && l.right <= c.plot.right + 0.5, `label "${l.text}" stays inside the chart: ${l.left} to ${l.right}`);
    if (i) assert.ok(l.left - sorted[i - 1].right >= 6, `labels "${sorted[i - 1].text}" and "${l.text}" keep apart`);
  });
};
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });
const settle = page => page.waitForTimeout(250);
const near = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b} (tolerance ${tol})`);

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const srv = createServer();
  const port = await srv.listen();
  const base = 'http://127.0.0.1:' + port;
  const sheet = () => srv.state.env.ss.getSheetByName('reports');
  const settings = () => srv.state.env.ss.getSheetByName('settings');
  srv.state.env.call('setup');

  // ---- seed: a spread of ages along a pretend corridor ------------------------
  const seed = [
    ['rseed01', 'spikes_seen', pacific(0), 'morning', 'yes', 45.55350, -122.66150],
    ['rseed02', 'spikes_seen', pacific(1), 'evening', 'no', 45.54410, -122.66152],
    ['rseed03', 'spikes_seen', pacific(9), '', '', 45.53590, -122.66145],
    ['rseed04', 'flat_tire', pacific(0), 'evening', '', 45.5480, -122.6617],
    ['rseed05', 'flat_tire', pacific(1), '', '', 45.5480, -122.6617],
    ['rseed06', 'flat_tire', pacific(3), 'night', '', 45.5480, -122.6617],
    ['rseed07', 'flat_tire', pacific(2), '', '', 45.5400, -122.6610],
    ['rseed08', 'flat_tire', pacific(12), '', '', 45.5325, -122.6603],
    ['rseed09', 'flat_tire', pacific(20), 'afternoon', '', 45.5290, -122.6603],
    ['rseed10', 'flat_tire', pacific(40), '', '', 45.5235, -122.6610],
    ['rseed11', 'flat_tire', pacific(5), '', '', 45.5590, -122.6505],
    ['rhidden', 'flat_tire', pacific(0), '', '', 45.5500, -122.6600]
  ];
  for (const s of seed) sheet().rows.push([s[0], '2026-12-06 10:00:00', s[1], s[2], s[3], s[4], s[5], s[6], 'dseed00000', s[0] === 'rhidden' ? 'x' : '']);
  srv.state.env.call('refreshMapNow');

  console.log('\nPhone, connected to the sheet');
  let { context, page, problems, external } = await newPage(browser, base);

  await step('loads reports and counts them', async () => {
    await page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    const i = await info(page);
    assert.equal(i.count, '11 reports');
    assert.equal(i.signs, 3);
    assert.equal(i.view, 'idle');
    assert.equal(await page.locator('#preview').isHidden(), true);
    assert.equal(await page.locator('.key-title').isHidden(), true, 'no key heading on a phone');
    assert.deepEqual(await page.locator('.key .legend li:visible').allInnerTexts(), ['Spikes seen', 'Flat tire, approximate spot']);
    assert.equal(await page.locator('.key-note').isHidden(), true);
    assert.deepEqual(await page.locator('.count-badge').allInnerTexts(), ['3'], 'only the stacked ring carries a number');
    await settle(page);
    await shot(page, '01-idle');
  });

  await step('layout: the visible middle sits between the search bar and the panel', async () => {
    const i = await info(page);
    assert.ok(i.insets.top > 50 && i.insets.top < 90, 'top inset ' + i.insets.top);
    assert.ok(i.insets.bottom > 220 && i.insets.bottom < 290, 'panel height ' + i.insets.bottom);
    near(i.pinPx.x, 195, 1, 'pin x');
    near(i.pinPx.y, i.insets.top + (844 - i.insets.top - i.insets.bottom) / 2, 1, 'pin y');
  });

  await step('chart: one bar per day, back to the oldest report', async () => {
    const c = await chart(page);
    assert.equal(c.gone, false);
    assert.equal(c.title, 'Reports by day');
    assert.deepEqual(c.heights, bars(41, 4, [[0, 2], [1, 2], [2, 1], [3, 1], [5, 1], [9, 1], [12, 1], [20, 1], [40, 1]]));
    assert.equal(c.note, 'Most: 2 in a day', 'two days tie, so no single day is named');
    assert.deepEqual(c.labels.map(l => l.text), ['Today', short(7), short(14), short(21), short(28), short(35)]);
    labelsFit(c);
    assert.deepEqual(c.barWidths, [6], 'every bar is the same whole number of pixels wide');
    near(c.plot.height, 28, 0.01, 'plot height on a phone');
    assert.ok(c.body.height >= 44, 'the tap area is at least a thumb tall: ' + c.body.height);
    assert.equal(c.label, `Bar chart: reports by day, ${short(40)} to ${short(0)}. 11 reports. The table after this chart lists them. Each row has a button that shows only its reports on the map.`);
    assert.equal(await page.locator('#trendBody').getAttribute('role'), 'img');
    assert.equal(c.table.length, 9, 'the table lists only days with reports');
    assert.deepEqual(c.table[0], [nice(40), '1']);
    assert.deepEqual(c.table[8], [nice(0), '2']);
    assert.deepEqual(c.tableButtons[8], ['Show only ' + nice(0), 'false', -1], 'a button per row, kept out of the tab order');
    assert.equal(c.panelOverflow, 0, 'the hidden table does not make the panel scroll');
    assert.equal(c.pill, null);
    assert.equal(c.dimmed, 0);
  });

  await step('chart: tapping a bar leaves only that day on the map', async () => {
    const cols = page.locator('.trend-col');
    const before = await info(page);
    await cols.nth(40).tap();                     // today: one sign and one flat tire
    let c = await chart(page), i = await info(page);
    assert.equal(i.count, '2 of 11 reports');
    assert.equal(i.signs, 1);
    assert.equal(i.ringReports, 1);
    assert.equal(c.pill, 'Only ' + nice(0));
    assert.equal(c.pillLabel, `Only ${nice(0)} is on the map. Show every day again`);
    assert.deepEqual(c.held, [40]);
    assert.equal(c.note, '', 'the pill takes the place of the line beside the title');
    assert.equal(c.dimmed, 8, 'the other eight bars step back');
    assert.deepEqual(c.tableButtons[8], ['Show only ' + nice(0), 'true', -1]);
    assert.equal(i.insets.bottom, before.insets.bottom, 'picking a day never changes the panel height');
    await settle(page);
    await shot(page, '01b-chart-one-day');

    await cols.nth(31).tap();                     // nine days ago: one sign, drawn faded while every day is showing
    c = await chart(page); i = await info(page);
    assert.equal(i.count, '1 of 11 reports');
    assert.equal(i.signs, 1);
    assert.equal(i.ringReports, 0);
    assert.deepEqual(i.signFade, [1], 'a day on its own shows at full strength');
    assert.equal(c.pill, 'Only ' + nice(9));
    assert.deepEqual(c.held, [31]);

    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForTimeout(200);
    assert.deepEqual((await chart(page)).held, [31], 'a refresh leaves the picked day alone');

    await cols.nth(31).tap();                     // the same bar again lets go
    c = await chart(page); i = await info(page);
    assert.equal(i.count, '11 reports');
    assert.equal(i.signs, 3);
    assert.equal(i.ringReports, 8);
    assert.deepEqual(i.signFade, [0.76, 1], 'and the older sign is faded again');
    assert.equal(c.pill, null);
    assert.deepEqual(c.held, []);
    assert.equal(c.dimmed, 0);
    assert.equal(c.note, 'Most: 2 in a day');
    assert.deepEqual(i.centre, before.centre, 'the map stayed where it was: every one of those days was already in view');
  });

  await step('chart: a thumb does not have to land exactly on a thin bar', async () => {
    const cols = page.locator('.trend-col');
    await cols.nth(30).tap();                     // ten days ago is empty, but nine days ago is one bar over
    let c = await chart(page);
    assert.deepEqual(c.held, [31], 'a tap beside a bar reaches for it');
    // The date labels under the bars are part of the tap area.
    const under = await cols.nth(20).boundingBox();
    await page.touchscreen.tap(under.x + under.width / 2, c.plot.bottom + 9);
    c = await chart(page);
    assert.deepEqual(c.held, [20]);
    assert.equal(c.pill, 'Only ' + nice(20));
    assert.equal((await info(page)).count, '1 of 11 reports');
    await cols.nth(10).tap();                     // thirty days ago: nothing within reach
    c = await chart(page);
    assert.deepEqual(c.held, [], 'a tap on an empty stretch lets go');
    assert.equal((await info(page)).count, '11 reports');
    await cols.nth(10).tap();
    assert.deepEqual((await chart(page)).held, [], 'and does nothing when nothing is picked');
  });

  await step('chart: sliding a finger along the bars runs the map through the days', async () => {
    const client = await context.newCDPSession(page);
    const box = (await chart(page)).plot;
    const y = box.top + box.height / 2;
    const touch = async (type, bar) => {
      await client.send('Input.dispatchTouchEvent', { type, touchPoints: bar == null ? [] : [{ x: box.left + (bar + 0.5) / 41 * box.width, y }] });
      await page.waitForTimeout(40);
      return [(await chart(page)).held, (await info(page)).count];
    };
    assert.deepEqual(await touch('touchStart', 39), [[39], '2 of 11 reports'], 'the map changes as soon as the finger is down');
    assert.deepEqual(await touch('touchMove', 38), [[38], '1 of 11 reports']);
    assert.deepEqual(await touch('touchMove', 37), [[37], '1 of 11 reports']);
    assert.deepEqual(await touch('touchMove', 24), [[24], '0 of 11 reports'], 'an empty day shows an empty map while the finger is on it');
    assert.equal((await info(page)).signs, 0);
    assert.deepEqual(await touch('touchMove', 31), [[31], '1 of 11 reports']);
    assert.deepEqual(await touch('touchEnd'), [[31], '1 of 11 reports'], 'lifting the finger keeps the day it was on');
    assert.equal((await chart(page)).pill, 'Only ' + nice(9));

    // Starting on the picked bar and sliding away is a slide, not a second tap.
    assert.deepEqual(await touch('touchStart', 31), [[31], '1 of 11 reports']);
    assert.deepEqual(await touch('touchMove', 20), [[20], '1 of 11 reports']);
    assert.deepEqual(await touch('touchMove', 10), [[10], '0 of 11 reports']);
    assert.deepEqual(await touch('touchEnd'), [[], '11 reports'], 'stopping on an empty stretch lets go');
    assert.equal((await chart(page)).note, 'Most: 2 in a day');
    await client.detach();
  });

  await step('chart: the picked day holds while the map is used, and lets go from the pill, the range buttons and Add a report', async () => {
    const cols = page.locator('.trend-col');
    const pick = async () => { await cols.nth(39).tap(); assert.deepEqual((await chart(page)).held, [39]); };   // yesterday: one sign, one flat tire
    await pick();
    await page.touchscreen.tap(60, 200);          // bare map
    assert.deepEqual((await chart(page)).held, [39], 'a tap on the map leaves the day alone');
    await page.locator('.sign-icon').first().tap();
    await page.locator('.leaflet-popup').waitFor();
    assert.match(await page.locator('.leaflet-popup-content').innerText(), /Report code rseed02/, 'the one sign left is yesterday\'s');
    await cols.nth(40).tap();
    assert.equal(await page.locator('.leaflet-popup').count(), 0, 'picking another day closes the open pin');
    assert.equal((await info(page)).count, '2 of 11 reports');

    // A report for the picked day arrives from the sheet.
    sheet().rows.push(['rlate01', '2026-12-06 10:00:00', 'spikes_seen', pacific(0), '', '', 45.5500, -122.6640, 'dseed00000', '']);
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForFunction(() => document.querySelector('#count').textContent === '3 of 12 reports');
    assert.deepEqual((await chart(page)).held, [40]);
    assert.equal((await info(page)).signs, 2);
    sheet().rows.splice(sheet().rows.findIndex(r => r[0] === 'rlate01'), 1);
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForFunction(() => document.querySelector('#count').textContent === '2 of 11 reports');

    await page.locator('#trendOnly').tap();
    let c = await chart(page);
    assert.deepEqual(c.held, []);
    assert.equal(c.pill, null);
    assert.equal((await info(page)).count, '11 reports');

    await pick();
    await page.locator('.seg label', { hasText: 'All' }).tap();
    assert.deepEqual((await chart(page)).held, [], 'pressing the range that is already on shows every day again');
    assert.equal((await info(page)).count, '11 reports');

    await pick();
    await page.locator('.seg label', { hasText: 'Past week' }).tap();
    assert.deepEqual((await chart(page)).held, [], 'a new range starts with every day showing');
    assert.equal((await info(page)).count, '7 reports');
    await cols.nth(7).tap();
    assert.equal((await info(page)).count, '2 of 7 reports', 'the count is out of the range in use');
    await page.locator('.seg label', { hasText: 'All' }).tap();
    assert.equal((await info(page)).count, '11 reports');

    await pick();
    await page.locator('#addBtn').tap();
    let i = await info(page);
    assert.equal(i.view, 'place');
    assert.equal(i.signs, 3, 'every pin is back while a report is being added');
    await page.locator('#cancelBtn').tap();
    i = await info(page);
    assert.equal(i.view, 'idle');
    assert.equal(i.count, '11 reports');
    assert.deepEqual((await chart(page)).held, []);
    // Cancelling leaves the map zoomed in on the spot. Put it back for the steps that follow.
    await page.evaluate(() => window.__spikeMap.showAt(window.L.latLng(45.5520, -122.6615), 13, true));
    await settle(page);
  });

  await step('range filter', async () => {
    await page.locator('.seg label', { hasText: 'Past week' }).tap();
    assert.equal((await info(page)).count, '7 reports');
    let c = await chart(page);
    assert.deepEqual(c.heights, bars(8, 4, [[0, 2], [1, 2], [2, 1], [3, 1], [5, 1]]));
    assert.deepEqual(c.labels.map(l => l.text), ['Today', short(2), short(4), short(6)]);
    labelsFit(c);
    assert.deepEqual(c.barWidths, [12], 'bars stay thin when there is room to spare');
    assert.match(c.label, /7 reports\./);
    await page.locator('.seg label', { hasText: 'Past month' }).tap();
    assert.equal((await info(page)).count, '10 reports');
    c = await chart(page);
    assert.deepEqual(c.heights, bars(31, 4, [[0, 2], [1, 2], [2, 1], [3, 1], [5, 1], [9, 1], [12, 1], [20, 1]]));
    assert.deepEqual(c.labels.map(l => l.text), ['Today', short(7), short(14), short(21), short(28)]);
    labelsFit(c);
    await page.locator('.seg label', { hasText: 'All' }).tap();
    assert.equal((await info(page)).count, '11 reports');
    assert.equal((await chart(page)).heights.length, 41);
  });

  await step('tapping a warning sign opens its details', async () => {
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5441, -122.66152), 15));
    await settle(page);
    const target = page.locator('.sign-icon').nth(1);
    await target.tap();
    const pop = page.locator('.leaflet-popup-content');
    await pop.waitFor();
    const text = await pop.innerText();
    assert.match(text, /Spikes seen on the road/);
    assert.match(text, /yesterday/);
    assert.match(text, /evening/);
    assert.match(text, /gone or cleared/);
    assert.match(text, /Report code rseed02/);
    assert.equal(await pop.locator('a').getAttribute('href'), 'https://www.reddit.com/r/Portland/');
    await settle(page);
    await shot(page, '02-popup-sign');
    await page.locator('.leaflet-popup-close-button').tap();
  });

  await step('tapping a flat-tire ring lists the grouped reports', async () => {
    const pt = await page.evaluate(() => { const p = window.__spikeMap.map.latLngToContainerPoint([45.5480, -122.6617]); return [p.x, p.y]; });
    const badge = await page.locator('.count-badge').boundingBox();
    assert.ok(Math.abs(badge.x + badge.width / 2 - pt[0]) < 1.5 && Math.abs(badge.y + badge.height / 2 - pt[1]) < 1.5, 'the number sits in the middle of its ring');
    assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).tagName, pt), 'CANVAS', 'the badge lets taps through to the ring');
    await page.touchscreen.tap(pt[0], pt[1]);
    const pop = page.locator('.leaflet-popup-content');
    await pop.waitFor();
    const text = await pop.innerText();
    assert.match(text, /3 flat tires reported around here/);
    assert.match(text, /today/);
    assert.match(text, /3 days ago\), night/);
    assert.match(text, /half a block/);
    await settle(page);
    await shot(page, '03-popup-flats');
    await page.evaluate(() => window.__spikeMap.map.closePopup());
  });

  await step('search: one clear match moves the map there', async () => {
    await page.locator('#q').tap();
    await page.keyboard.type('15th and alberta', { delay: 15 });
    const option = page.locator('#suggest button');
    await option.first().waitFor();
    assert.equal(await option.count(), 1);
    assert.match(await option.first().innerText(), /NE 15th Ave & NE Alberta St/);
    await shot(page, '04-search-suggest');
    await option.first().tap();
    await page.waitForFunction(() => window.__spikeMap.map.getZoom() === 17);
    await settle(page);
    const i = await info(page);
    near(i.pin[0], 45.55905, 0.00003, 'lat under pin');
    near(i.pin[1], -122.65052, 0.00003, 'lng under pin');
    assert.equal(await page.locator('#suggest').isHidden(), true);
    assert.equal(await page.inputValue('#q'), 'NE 15th Ave & NE Alberta St');
    assert.ok(external.some(u => u.startsWith('findAddressCandidates?') && u.includes('magicKey=MK-15-ALBERTA')), 'used the magic key');
    await shot(page, '05-search-result');
  });

  await step('search: Enter with two matches offers both, Enter again takes the first', async () => {
    await page.fill('#q', '');
    await page.locator('#q').tap();
    await page.keyboard.type('gra', { delay: 5 });
    await page.keyboard.insertText('nd & burnside');
    await page.keyboard.press('Enter');
    const option = page.locator('#suggest button');
    await option.nth(1).waitFor();
    assert.equal(await option.count(), 2);
    await page.locator('#q').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lat - 45.52298) < 0.0001);
  });

  await step('search: an address the key lookup misses is retried as plain text', async () => {
    await page.fill('#q', '3400 ne mlk');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lat - 45.54796) < 0.0001);
  });

  await step('search: falls back to Nominatim, then says so plainly when nothing matches', async () => {
    await page.fill('#q', 'pittock mansion');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lng - -122.7163) < 0.0002);
    assert.ok(external.some(u => u.startsWith('nominatim?')));
    await page.fill('#q', 'zzzz nowhere');
    await page.keyboard.press('Enter');
    await page.locator('#toast.show').waitFor();
    assert.match(await page.locator('#toast').innerText(), /No match/);
  });

  await step('search: place names from the geocoder are shown as text, never as markup', async () => {
    await page.fill('#q', '');
    await page.locator('#q').tap();
    await page.keyboard.type('<img bold', { delay: 5 });
    await page.locator('#suggest button').first().waitFor();
    assert.equal(await page.locator('#suggest img, #suggest b').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    await page.fill('#q', '');
    await page.evaluate(() => window.__spikeMap.map.fire('click'));
  });

  await step('my location', async () => {
    await page.locator('#locateBtn').tap();
    await page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lat - 45.5581) < 0.0001);
    near((await info(page)).pin[1], -122.6612, 0.0001, 'lng');
  });

  let flatId = null;
  await step('add a flat tire: place, details, add', async () => {
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5462, -122.6614), 13));
    await page.locator('#addBtn').tap();
    let i = await info(page);
    assert.equal(i.view, 'place');
    assert.equal(i.zoom, 15, 'zooms in to start placing');
    assert.equal(await page.locator('.crosshair-pin').isVisible(), true);
    near(i.pin[0], 45.5462, 0.0002, 'kept the same spot under the pin');
    await settle(page);
    await shot(page, '06-place');

    await page.locator('#setSpotBtn').tap();
    i = await info(page);
    assert.equal(i.view, 'place', 'too far out to set');
    assert.equal(i.zoom, 17);
    assert.match(await page.locator('#toast').innerText(), /Zoomed in/);
    await page.evaluate(() => window.__spikeMap.map.panBy([37, -52], { animate: false }));
    const spot = (await info(page)).pin;
    await page.locator('#setSpotBtn').tap();
    i = await info(page);
    assert.equal(i.view, 'details');
    assert.equal(await page.locator('.crosshair-pin').isHidden(), true);
    near(i.pin[0], spot[0], 0.00002, 'pin stayed on the chosen spot (lat)');
    near(i.pin[1], spot[1], 0.00002, 'pin stayed on the chosen spot (lng)');
    await settle(page);
    await shot(page, '07-details-empty');

    await page.locator('#submitBtn').tap();
    assert.match(await page.locator('#formError').innerText(), /Choose what happened/);
    assert.equal(srv.state.posts.length, 0);

    await page.locator('.choice', { hasText: 'I got a flat tire' }).tap();
    assert.equal(await page.locator('#stillField').isHidden(), true);
    assert.equal(await page.locator('#formError').isHidden(), true);
    await page.locator('.chip', { hasText: 'Yesterday' }).tap();
    await page.locator('.chip', { hasText: 'Evening' }).tap();
    await page.locator('.chip', { hasText: 'Night' }).tap();
    await page.locator('.chip', { hasText: 'Night' }).tap(); // tap again clears it
    await page.locator('.chip', { hasText: 'Evening' }).tap();
    await settle(page);
    await shot(page, '08-details-filled');
    await page.locator('#submitBtn').tap();
    await page.locator('.view-done').waitFor();
    assert.equal(await page.locator('#doneTitle').innerText(), 'Added to the map');
    const official = await page.locator('#doneOfficial').innerText();
    assert.doesNotMatch(official, /503-823-1700/, 'no road-crew line for a flat');
    assert.match(official, /503-823-3333/);
    assert.equal(await page.locator('#doneOfficial a[href="https://www.portland.gov/police/cor"]').count(), 1);
    await settle(page);
    await shot(page, '09-done-flat');

    assert.equal(srv.state.posts.length, 1);
    assert.equal(srv.state.posts[0].type, 'text/plain;charset=utf-8');
    const sent = JSON.parse(srv.state.posts[0].body);
    assert.deepEqual(Object.keys(sent).sort(), ['date', 'device', 'lat', 'lng', 'still', 'tod', 'type', 'website']);
    assert.equal(sent.type, 'f'); assert.equal(sent.date, pacific(1)); assert.equal(sent.tod, 'e'); assert.equal(sent.still, ''); assert.equal(sent.website, '');
    assert.match(sent.device, /^[a-z0-9]{20}$/);
    const row = sheet().rows[sheet().rows.length - 1];
    flatId = row[0];
    assert.deepEqual(row.slice(2, 6), ['flat_tire', pacific(1), 'evening', '']);
    near(row[6], spot[0], 0.00026, 'stored lat is within the half-block grid');
    near(row[7], spot[1], 0.00036, 'stored lng is within the half-block grid');
    assert.equal(row[9], '');

    assert.equal(await page.locator('#doneCode').innerText(), flatId, 'the code on screen is the row id in the sheet');
    assert.equal(await page.locator('#photoPrompt').innerText(), 'Got a photo of the spikes or the street? Post it in the discussion thread with this code.');
    assert.equal(await page.locator('#photoPrompt a').getAttribute('href'), 'https://www.reddit.com/r/Portland/');
    assert.match(official, /Keep the spike and a photo/);
    await page.locator('#copyCodeBtn').tap();
    await page.locator('#toast.show').waitFor();
    assert.equal(await page.locator('#toast').innerText(), 'Copied ' + flatId);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), flatId);
    await shot(page, '09b-done-copied');

    await page.locator('#doneBtn').tap();
    i = await info(page);
    assert.equal(i.view, 'idle');
    assert.equal(i.count, '12 reports');
    const c = await chart(page);
    assert.equal(c.heights[39], 75, 'yesterday now has three of a scale of four');
    assert.equal(c.note, 'Most: 3 on ' + nice(1), 'one busiest day gets named');
  });

  await step('add a sighting with spikes still there: shows the road-crew number', async () => {
    await page.locator('#addBtn').tap();
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5512, -122.6615), 18));
    await page.locator('#setSpotBtn').tap();
    assert.equal((await info(page)).view, 'details');
    assert.equal(await page.locator('input[name="type"]:checked').count(), 0, 'form starts fresh');
    assert.equal(await page.locator('input[name="tod"]:checked').count(), 0);
    await page.locator('.choice', { hasText: 'I saw spikes on the road' }).tap();
    assert.equal(await page.locator('#stillField').isVisible(), true);
    await page.locator('.chip', { hasText: /^Yes$/ }).tap();
    await page.locator('.chip', { hasText: 'Earlier' }).tap();
    assert.equal(await page.locator('#dateInput').isVisible(), true);
    assert.equal(await page.inputValue('#dateInput'), pacific(2));
    assert.equal(await page.getAttribute('#dateInput', 'max'), pacific(0));
    await page.fill('#dateInput', pacific(4));
    await settle(page);
    await shot(page, '10-details-sighting');
    await page.locator('#submitBtn').tap();
    await page.locator('.view-done').waitFor();
    const official = await page.locator('#doneOfficial').innerText();
    assert.match(official, /503-823-1700/);
    assert.equal(await page.locator('#doneOfficial a[href="tel:+15038231700"]').count(), 1);
    await settle(page);
    await shot(page, '11-done-sighting');
    const row = sheet().rows[sheet().rows.length - 1];
    assert.deepEqual(row.slice(2, 6), ['spikes_seen', pacific(4), '', 'yes']);
    near(row[6], 45.5512, 0.00002, 'sightings keep their exact spot');
    await page.locator('#anotherBtn').tap();
    assert.equal((await info(page)).view, 'place');
    await page.locator('#cancelBtn').tap();
    const i = await info(page);
    assert.equal(i.view, 'idle');
    assert.equal(i.signs, 4);
    assert.equal(i.count, '13 reports');
    assert.equal((await chart(page)).heights[36], 25, 'the sighting from four days ago has its bar');
  });

  await step('change the spot goes back and keeps the answers', async () => {
    await page.locator('#addBtn').tap();
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5300, -122.6600), 17));
    await page.locator('#setSpotBtn').tap();
    await page.locator('.choice', { hasText: 'I got a flat tire' }).tap();
    await page.locator('#backBtn').tap();
    let i = await info(page);
    assert.equal(i.view, 'place');
    near(i.pin[0], 45.5300, 0.00003, 'returned to the same spot');
    await page.locator('#setSpotBtn').tap();
    assert.equal(await page.locator('input[name="type"]:checked').getAttribute('value'), 'f');
    await page.keyboard.press('Escape');
    assert.equal((await info(page)).view, 'details', 'Escape does not throw away a filled form');
    await page.locator('#backBtn').tap();
    await page.keyboard.press('Escape');
    assert.equal((await info(page)).view, 'idle');
  });

  await step('server refusals show the server\'s own words', async () => {
    settings().rows[1][1] = 'no';
    await page.locator('#addBtn').tap();
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5310, -122.6600), 17));
    await page.locator('#setSpotBtn').tap();
    await page.locator('.choice', { hasText: 'I got a flat tire' }).tap();
    await page.locator('#submitBtn').tap();
    await page.locator('#formError').waitFor();
    assert.equal(await page.locator('#formError').innerText(), 'New reports are paused right now.');
    assert.equal((await info(page)).view, 'details');
    await shot(page, '12-refused');
    settings().rows[1][1] = 'yes';
    await page.locator('#submitBtn').tap();
    await page.locator('.view-done').waitFor();
    await page.locator('#doneBtn').tap();
  });

  await step('a dropped connection keeps the form and explains', async () => {
    await page.locator('#addBtn').tap();
    await page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5320, -122.6600), 17));
    await page.locator('#setSpotBtn').tap();
    await page.locator('.choice', { hasText: 'I got a flat tire' }).tap();
    srv.state.mode = 'down';
    await page.locator('#submitBtn').tap();
    await page.locator('#formError').waitFor();
    assert.match(await page.locator('#formError').innerText(), /did not go through/);
    assert.equal(await page.locator('#submitBtn').isEnabled(), true);
    assert.equal(await page.locator('#submitBtn').innerText(), 'Add to the map');
    srv.state.mode = 'ok';
    await page.locator('#backBtn').tap();
    await page.locator('#cancelBtn').tap();
  });

  await step('about sheet and the data download', async () => {
    await page.locator('#aboutBtn').tap();
    await page.locator('.about-card').waitFor();
    const text = await page.locator('.about-card').innerText();
    assert.match(text, /not a police report/);
    assert.match(text, /503-823-1700/);
    assert.match(text, /Call 911/);
    assert.match(text, /The map does not take photos\. Got a photo of the spikes or the street\? Post it in the discussion thread with your report code\./);
    assert.equal(await page.locator('#aboutPhotos a').getAttribute('href'), 'https://www.reddit.com/r/Portland/');
    assert.equal(await page.locator('#contactLink').getAttribute('href'), 'https://www.reddit.com/r/Portland/');
    await settle(page);
    await shot(page, '13-about');
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#csvBtn').tap()]);
    const csv = fs.readFileSync(await download.path(), 'utf8').trim().split('\n');
    assert.equal(csv[0], 'id,type,date,time_of_day,still_there,lat,lng');
    assert.equal(csv.length, 1 + (await info(page)).reports);
    assert.ok(csv.some(l => l.startsWith('rseed02,spikes_seen,' + pacific(1) + ',evening,no,45.54410,-122.66152')));
    assert.ok(!csv.some(l => l.includes('rhidden')));
    assert.match(download.suggestedFilename(), /^pdx-spike-reports-\d{4}-\d{2}-\d{2}\.csv$/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#about').isHidden(), true);
  });

  await step('a notice from the sheet shows as plain text and can be dismissed', async () => {
    settings().rows[3][1] = 'Police ask anyone hit near <b>MLK</b> to file a report. <img src=x onerror="window.__xss=2">';
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.locator('#notice').waitFor();
    assert.equal(await page.locator('#noticeText').innerText(), 'Police ask anyone hit near <b>MLK</b> to file a report. <img src=x onerror="window.__xss=2">');
    assert.equal(await page.locator('#notice b, #notice img').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    const withNotice = (await info(page)).insets.top;
    await settle(page);
    await shot(page, '14-notice');
    await page.locator('#noticeClose').tap();
    assert.ok((await info(page)).insets.top < withNotice, 'layout tightens again');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#notice').isHidden(), true, 'stays dismissed');
    settings().rows[3][1] = '';
    srv.state.env.call('refreshMapNow');
  });

  await step('pausing reports from the sheet disables the button', async () => {
    settings().rows[1][1] = 'no';
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForFunction(() => document.querySelector('#addBtn').disabled);
    assert.equal(await page.locator('#addBtn').innerText(), 'New reports are paused');
    await shot(page, '15-paused');
    settings().rows[1][1] = 'yes';
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForFunction(() => !document.querySelector('#addBtn').disabled);
  });

  await step('hiding a row in the sheet takes the pin off the map', async () => {
    const before = (await info(page)).reports;
    const rows = sheet().rows;
    rows.find(r => r[0] === flatId)[9] = 'spam';
    srv.state.env.call('refreshMapNow');
    await page.evaluate(() => window.__spikeMap.load(true));
    await page.waitForFunction(n => window.__spikeMap.state.reports.length === n - 1, before);
  });

  await step('no script errors on the phone run (the simulated outage aside)', async () => { assert.deepEqual(problems.filter(p => !/status of 500/.test(p)), []); });
  await context.close();

  // ---- second visit: cached list shows before the network answers -----------------
  console.log('\nOther situations');
  await step('reports that fail to load can be retried', async () => {
    srv.state.mode = 'down';
    const s = await newPage(browser, base);
    await s.page.locator('#count button').waitFor();
    assert.match(await s.page.locator('#count').innerText(), /did not load/);
    assert.equal((await chart(s.page)).gone, true, 'no chart without a list');
    await shot(s.page, '16-load-failed');
    srv.state.mode = 'ok';
    await s.page.locator('#count button').tap();
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    assert.equal((await chart(s.page)).gone, false);
    assert.deepEqual(s.problems.filter(p => !/500|Failed to load resource/.test(p)), []);
    await s.context.close();
  });

  await step('a returning visitor sees the last list at once, even if the sheet is slow', async () => {
    const s = await newPage(browser, base);
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    const n = (await info(s.page)).reports;
    srv.state.mode = 'down';
    await s.page.reload({ waitUntil: 'load' });
    await s.page.waitForFunction(() => window.__spikeMap);
    const i = await info(s.page);
    assert.equal(i.reports, n);
    await s.page.waitForFunction(() => /reports, not refreshed$/.test(document.querySelector('#count').textContent));
    srv.state.mode = 'ok';
    await s.context.close();
  });

  await step('preview mode: no sheet connected, nothing is sent anywhere', async () => {
    srv.state.config = { apiUrl: '', title: 'PDX tire spike map', contactUrl: '' };
    const before = srv.state.posts.length;
    const s = await newPage(browser, base);
    assert.equal(await s.page.locator('#preview').isVisible(), true);
    await s.page.waitForFunction(() => document.querySelector('#count').textContent === 'No reports yet');
    assert.equal((await chart(s.page)).gone, true, 'nothing to chart yet');
    await settle(s.page);
    await shot(s.page, '17-preview-empty');
    await s.page.locator('#addBtn').tap();
    await s.page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5462, -122.6614), 17));
    await s.page.locator('#setSpotBtn').tap();
    await s.page.locator('.choice', { hasText: 'I saw spikes on the road' }).tap();
    await s.page.locator('#submitBtn').tap();
    await s.page.locator('.view-done').waitFor();
    assert.equal(await s.page.locator('#doneCode').innerText(), 'demo1');
    assert.equal(await s.page.locator('#photoPrompt').innerText(), 'Got a photo of the spikes or the street? Post it in the thread where you found this map with this code.');
    assert.equal(await s.page.locator('#photoPrompt a').count(), 0);
    await s.page.locator('#doneBtn').tap();
    assert.equal((await info(s.page)).count, '1 report');
    const c = await chart(s.page);
    assert.equal(c.gone, false);
    assert.deepEqual(c.heights, bars(31, 4, [[0, 1]]), 'a month of days, one short bar today');
    assert.equal(c.note, '', 'one report is not worth a "most" line');
    assert.equal(srv.state.posts.length, before);
    assert.equal(await s.page.locator('#contactP').isHidden(), true);
    assert.deepEqual(s.problems, []);
    await s.context.close();
    srv.state.config = { apiUrl: '/exec', title: 'PDX tire spike map', contactUrl: 'https://www.reddit.com/r/Portland/' };
  });

  await step('location refused: a plain message, the map stays usable', async () => {
    const s = await newPage(browser, base, { noGeo: true });
    await s.page.locator('#locateBtn').tap();
    await s.page.locator('#toast.show').waitFor();
    assert.match(await s.page.locator('#toast').innerText(), /Could not get your location/);
    await s.context.close();
  });

  await step('OpenStreetMap tiles blocked: falls back to the City basemap', async () => {
    const s = await newPage(browser, base, { tilesDown: true });
    await s.page.waitForFunction(() => /City of Portland/.test(document.querySelector('.leaflet-control-attribution').textContent), null, { timeout: 15000 });
    assert.ok(s.external.some(u => /^\d+\?/.test(u) || u.includes('?')), 'requested City tiles');
    await s.context.close();
  });

  await step('geocoder unreachable: search still answers through the backup', async () => {
    const s = await newPage(browser, base, { geocoderDown: true });
    await s.page.fill('#q', 'pittock mansion');
    await s.page.keyboard.press('Enter');
    await s.page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lng - -122.7163) < 0.0002);
    await s.context.close();
  });

  await step('geocoder that refuses cross-site reads: search switches to the script callback', async () => {
    const s = await newPage(browser, base, { noCors: true });
    await s.page.locator('#q').tap();
    await s.page.keyboard.type('15th and alberta', { delay: 10 });
    const option = s.page.locator('#suggest button');
    await option.first().waitFor();
    assert.match(await option.first().innerText(), /NE 15th Ave & NE Alberta St/);
    await option.first().tap();
    await s.page.waitForFunction(() => Math.abs(window.__spikeMap.pinLatLng().lat - 45.55905) < 0.0001);
    const viaScript = s.external.filter(u => u.includes('callback=__geo'));
    assert.ok(viaScript.length >= 2, 'callback requests: ' + viaScript.length);
    assert.ok(viaScript.some(u => u.includes('magicKey=MK-15-ALBERTA')));
    const plainAfterSwitch = s.external.slice(s.external.findIndex(u => u.includes('callback=')) + 1).filter(u => !u.includes('callback=') && !u.startsWith('nominatim'));
    assert.deepEqual(plainAfterSwitch, [], 'once switched, it stops trying the blocked way');
    assert.equal(await s.page.evaluate(() => Object.keys(window).filter(k => k.startsWith('__geo')).length <= 3), true);
    assert.deepEqual(s.problems.filter(p => !/CORS policy|net::ERR_/.test(p)), []);
    await s.context.close();
  });

  await step('a visitor whose clock is in another time zone still gets Portland\'s "today"', async () => {
    const s = await newPage(browser, base, { tz: 'Asia/Tokyo' });
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    assert.equal(await s.page.evaluate(() => window.__spikeMap.state.today), pacific(0));
    await s.context.close();
  });

  await step('small phone: the details form fits by scrolling and the pin stays in view', async () => {
    const s = await newPage(browser, base, { device: { ...PHONE, viewport: { width: 360, height: 640 } } });
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    const small = await chart(s.page);
    assert.equal(small.gone, false, 'the chart still fits here');
    labelsFit(small);
    assert.equal(small.barWidths.length, 1);
    const idle = await info(s.page);
    assert.ok(640 - idle.insets.top - idle.insets.bottom >= 300, 'the map keeps at least 300px: ' + JSON.stringify(idle.insets));
    await settle(s.page);
    await shot(s.page, '18a-small-idle');
    await s.page.locator('#addBtn').tap();
    await s.page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5462, -122.6614), 17));
    await settle(s.page);
    await shot(s.page, '18-small-place');
    await s.page.locator('#setSpotBtn').tap();
    await s.page.locator('.choice', { hasText: 'I saw spikes on the road' }).tap();
    await settle(s.page);
    const box = await s.page.locator('#panel').boundingBox();
    assert.ok(box.height <= 640 * 0.75, 'panel height ' + box.height);
    const pinBox = await s.page.locator('.pin-icon').boundingBox();
    assert.ok(pinBox.y > 60 && pinBox.y + pinBox.height < box.y + 4, 'draft pin visible above the panel: ' + JSON.stringify(pinBox) + ' panel top ' + box.y);
    await shot(s.page, '19-small-details');
    await s.page.locator('#submitBtn').scrollIntoViewIfNeeded();
    await s.page.locator('#submitBtn').tap();
    await s.page.locator('.view-done').waitFor();
    await settle(s.page);
    await shot(s.page, '20-small-done');
    assert.deepEqual(s.problems, []);
    await s.context.close();
  });

  await step('short screen: the chart steps aside so the map keeps its room', async () => {
    const s = await newPage(browser, base, { device: { ...PHONE, viewport: { width: 360, height: 560 } } });
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    assert.equal((await chart(s.page)).gone, true);
    const i = await info(s.page);
    assert.ok(i.insets.bottom < 210, 'the panel stays compact: ' + i.insets.bottom);
    await settle(s.page);
    await shot(s.page, '20a-short-idle');
    assert.deepEqual(s.problems, []);
    await s.context.close();
  });

  await step('desktop: panel floats left, map centre shifts right of it', async () => {
    const s = await newPage(browser, base, { device: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } });
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    const i = await info(s.page);
    assert.equal(i.insets.left, 416);
    near(i.pinPx.x, 416 + (1280 - 416) / 2, 1, 'pin x');
    near(i.pinPx.y, 400, 1, 'pin y');
    assert.equal(await s.page.locator('.leaflet-control-zoom').count(), 1);
    assert.equal(await s.page.locator('.key-title').innerText(), 'Map key');
    assert.deepEqual(await s.page.locator('.key .legend li:visible').allInnerTexts(), ['Spikes seen', 'Flat tire, approximate spot', 'Numbered ring: several flats in one spot', 'Faded pin: an older report']);
    assert.deepEqual(await s.page.locator('.count-badge').allInnerTexts(), ['3'], 'one stack of three in the seed data');
    assert.equal(await s.page.locator('.key-note').innerText(), 'Click a pin to see its date.');
    const iconBox = await s.page.locator('.key .legend svg').first().boundingBox();
    assert.equal(Math.round(iconBox.width), 26, 'key icons match the size of the pins on the map');
    const panelBox = await s.page.locator('#panel').boundingBox();
    assert.ok(panelBox.y > 80 && panelBox.y + panelBox.height <= 800 - 14, 'the taller card still fits: ' + JSON.stringify(panelBox));

    // The chart: hover a bar with the mouse, or walk the bars with the arrow keys.
    const dates = sheet().rows.slice(1).filter(r => !String(r[9] || '').trim()).map(r => r[3]);
    const onDay = ago => dates.filter(d => d === pacific(ago)).length;
    const said = n => n === 0 ? 'No reports' : n === 1 ? '1 report' : n + ' reports';
    let c = await chart(s.page);
    assert.equal(c.gone, false);
    near(c.plot.height, 44, 0.01, 'plot height in the card');
    assert.equal(c.heights.length, 41);
    assert.equal(c.barWidths.length, 1, 'bars share one width: ' + c.barWidths);
    assert.equal(c.barWidths[0], Math.round(c.barWidths[0]));
    labelsFit(c);
    assert.equal(c.panelOverflow, 0);
    assert.equal(c.table.reduce((sum, row) => sum + Number(row[1]), 0), i.reports, 'the table adds up to the count');
    const resting = c.note;
    assert.match(resting, /^Most: \d+ /);
    const cols = s.page.locator('.trend-col');
    await cols.nth(40).hover();
    c = await chart(s.page);
    assert.equal(c.note, said(onDay(0)) + ' on ' + nice(0));
    assert.deepEqual(c.on, [40]);
    await cols.nth(34).hover();
    assert.equal((await chart(s.page)).note, said(onDay(6)) + ' on ' + nice(6));
    await s.page.mouse.move(900, 300);
    c = await chart(s.page);
    assert.deepEqual(c.on, [], 'moving off the chart lets go');
    assert.equal(c.note, resting);
    await s.page.focus('#locateBtn');
    await s.page.keyboard.press('Tab');
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendBody', 'the chart is one stop in the tab order');
    c = await chart(s.page);
    assert.deepEqual(c.on, [40], 'the keyboard starts on today');
    assert.equal(c.note, said(onDay(0)) + ' on ' + nice(0));
    await s.page.keyboard.press('ArrowLeft');
    await s.page.keyboard.press('ArrowLeft');
    assert.equal((await chart(s.page)).note, said(onDay(2)) + ' on ' + nice(2));
    await s.page.keyboard.press('Home');
    assert.equal((await chart(s.page)).note, said(onDay(40)) + ' on ' + nice(40));
    await s.page.keyboard.press('ArrowLeft');
    assert.deepEqual((await chart(s.page)).on, [0], 'stops at the first bar');
    await s.page.keyboard.press('End');
    await s.page.keyboard.press('ArrowRight');
    assert.deepEqual((await chart(s.page)).on, [40], 'stops at the last bar');
    await s.page.keyboard.press('ArrowLeft');
    await settle(s.page);
    await shot(s.page, '21b-desktop-chart-keyboard');
    await s.page.keyboard.press('Tab');
    c = await chart(s.page);
    assert.deepEqual(c.on, []);
    assert.equal(c.note, resting);
    assert.equal(await s.page.evaluate(() => document.activeElement.name), 'range', 'the range buttons come next');

    // Click a bar: only that day stays on the map. Reading another bar with the mouse does not change the map.
    const onMap = async () => { const d = await info(s.page); return [d.count, d.signs + d.ringReports]; };
    const all = [i.reports + ' reports', i.reports];
    const only = ago => [`${onDay(ago)} of ${i.reports} reports`, onDay(ago)];
    assert.equal(await s.page.locator('#trendBody').evaluate(el => getComputedStyle(el).cursor), 'pointer');
    await cols.nth(40).click();
    c = await chart(s.page);
    assert.deepEqual(await onMap(), only(0));
    assert.equal(c.pill, 'Only ' + nice(0));
    assert.deepEqual(c.held, [40]);
    await cols.nth(39).hover();
    c = await chart(s.page);
    assert.equal(c.note, said(onDay(1)) + ' on ' + nice(1), 'the line beside the title reads the bar under the mouse');
    assert.equal(c.pill, null);
    assert.deepEqual([c.held, c.on], [[40], [39]]);
    assert.deepEqual(await onMap(), only(0), 'and the map still shows the picked day');
    await settle(s.page);
    await shot(s.page, '21c-desktop-day-picked-reading-another');
    await s.page.mouse.move(900, 300);
    assert.equal((await chart(s.page)).pill, 'Only ' + nice(0), 'the pill is back once the mouse leaves');
    await settle(s.page);
    await shot(s.page, '21d-desktop-day-picked');
    await cols.nth(39).click();
    assert.deepEqual(await onMap(), only(1), 'a click on another bar moves to that day');
    await s.page.mouse.move(900, 300);
    await s.page.locator('#trendOnly').click();
    assert.deepEqual(await onMap(), all);
    assert.deepEqual((await chart(s.page)).held, []);
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendBody', 'the pill hands the focus to the chart when it goes');
    await cols.nth(40).click();
    await cols.nth(10).click();
    assert.deepEqual(await onMap(), all, 'a click on an empty day lets go');

    // Hold the mouse button and drag: the map follows, and keeps the bar the button came up on.
    const from = await cols.nth(40).boundingBox(), to = await cols.nth(38).boundingBox();
    await s.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await s.page.mouse.down();
    assert.deepEqual(await onMap(), only(0));
    await s.page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
    assert.deepEqual(await onMap(), only(2));
    await s.page.mouse.up();
    assert.deepEqual((await chart(s.page)).held, [38]);
    await s.page.mouse.move(900, 300);

    // Keyboard: Enter or Space picks the bar being read, Shift+Tab reaches the pill, Escape lets go.
    await s.page.focus('#locateBtn');
    await s.page.keyboard.press('Tab');
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendOnly', 'with a day picked, the pill comes first');
    await s.page.keyboard.press('Tab');
    c = await chart(s.page);
    assert.deepEqual(c.on, [38], 'the keyboard starts on the picked bar');
    await s.page.keyboard.press('ArrowRight');
    await s.page.keyboard.press('Enter');
    assert.deepEqual(await onMap(), only(1));
    await s.page.keyboard.press('ArrowLeft');
    await s.page.keyboard.press('ArrowLeft');
    c = await chart(s.page);
    assert.equal(c.note, said(onDay(3)) + ' on ' + nice(3));
    assert.deepEqual([c.held, c.on, c.pill], [[39], [37], null]);
    await s.page.keyboard.press('Shift+Tab');
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendOnly', 'the pill is still in the tab order while another bar is being read');
    assert.equal((await chart(s.page)).pill, 'Only ' + nice(1));
    await settle(s.page);
    await shot(s.page, '21e-desktop-pill-focus');
    await s.page.keyboard.press('Enter');
    assert.deepEqual(await onMap(), all);
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendBody');
    await s.page.keyboard.press('Space');
    assert.deepEqual(await onMap(), only(0), 'Space picks too');
    await s.page.keyboard.press('Space');
    assert.deepEqual(await onMap(), all, 'and lets go on the same bar');
    await s.page.keyboard.press('Enter');
    await s.page.keyboard.press('Escape');
    assert.deepEqual(await onMap(), all, 'Escape lets go');
    await s.page.keyboard.press('Enter');
    await s.page.keyboard.press('Shift+Tab');
    await s.page.keyboard.press('Escape');
    assert.deepEqual(await onMap(), all, 'from the pill as well');
    assert.equal(await s.page.evaluate(() => document.activeElement.id), 'trendBody');
    // Elsewhere on the page Escape keeps its usual jobs and leaves the picked day alone.
    await s.page.keyboard.press('Enter');
    await s.page.focus('#q');
    await s.page.keyboard.press('Escape');
    assert.deepEqual(await onMap(), only(0));
    await s.page.locator('#trendOnly').click();
    assert.deepEqual(await onMap(), all);

    // Without a pointer or the arrow keys: the table's buttons do the same thing.
    await s.page.evaluate(() => document.querySelector('#trendTable tbody tr:last-child button').click());
    c = await chart(s.page);
    assert.deepEqual(await onMap(), only(0));
    assert.deepEqual(c.tableButtons[c.tableButtons.length - 1], ['Show only ' + nice(0), 'true', -1]);
    await s.page.evaluate(() => document.querySelector('#trendTable tbody tr:last-child button').click());
    assert.deepEqual(await onMap(), all);
    await s.page.locator('#title').click();

    await s.page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5441, -122.66152), 14));
    await settle(s.page);
    await shot(s.page, '21-desktop');
    await s.page.locator('#addBtn').click();
    await settle(s.page);
    await shot(s.page, '22-desktop-place');
    assert.deepEqual(s.problems, []);
    await s.context.close();
  });

  await step('chart: picking a day moves the map to where that day\'s reports are, and never zooms in', async () => {
    // Its own small sheet. Twenty days ago: one flat tire. Today: two reports about 600 metres apart. Yesterday: one, at a spot today shares.
    // Five days ago: six close together in the east and two stragglers 13 km to the west.
    const keep = sheet().rows.splice(1);
    const far = [45.5290, -122.6603], signToday = [45.5535, -122.6615], shared = [45.5480, -122.6617];
    const cluster = [[45.5000, -122.5800], [45.5010, -122.5790], [45.5020, -122.5810], [45.4990, -122.5805], [45.5005, -122.5820], [45.5015, -122.5795]];
    const stragglers = [[45.5000, -122.7500], [45.5010, -122.7510]];
    const rows = [['flat_tire', 20, far], ['spikes_seen', 0, signToday], ['flat_tire', 0, shared], ['flat_tire', 1, shared]]
      .concat(cluster.map(spot => ['spikes_seen', 5, spot]), stragglers.map(spot => ['spikes_seen', 5, spot]));
    rows.forEach((r, n) => sheet().rows.push(['rview' + String(n).padStart(2, '0'), '2026-12-06 10:00:00', r[0], pacific(r[1]), '', '', r[2][0], r[2][1], 'dseed00000', '']));
    srv.state.env.call('refreshMapNow');
    const s = await newPage(browser, base);
    await s.page.waitForFunction(() => document.querySelector('#count').textContent === '12 reports');
    const cols = s.page.locator('.trend-col');
    assert.equal(await cols.count(), 31);
    const look = async (lat, lng, zoom) => {
      await s.page.evaluate(([lat, lng, zoom]) => window.__spikeMap.showAt(window.L.latLng(lat, lng), zoom, true), [lat, lng, zoom]);
      await settle(s.page);
    };
    const open = async spot => (await onScreen(s.page, spot[0], spot[1])).open;
    const tap = async bar => { await cols.nth(bar).tap(); await settle(s.page); return info(s.page); };
    const letGo = () => s.page.locator('#trendOnly').tap();

    // Zoomed in on a corner of town with no reports: the map goes to the picked day, at the same zoom.
    await look(45.5800, -122.7400, 15);
    assert.equal(await open(far), false);
    let i = await tap(10);                        // twenty days ago
    assert.equal(i.count, '1 of 12 reports');
    assert.equal(i.zoom, 15, 'one spot needs no zooming');
    assert.equal(await open(far), true);

    // Today's two reports are both out of view from here. They fit at this zoom, so the map only slides.
    assert.deepEqual([await open(signToday), await open(shared)], [false, false]);
    i = await tap(30);
    assert.equal(i.count, '2 of 12 reports');
    assert.equal(i.zoom, 15);
    assert.deepEqual([await open(signToday), await open(shared)], [true, true]);

    // Yesterday's flat tire is at a spot already in view, so the map stays where it is.
    let before = i.centre;
    i = await tap(29);
    assert.equal(i.count, '1 of 12 reports');
    assert.deepEqual(i.centre, before);

    // From close in and far away, it zooms out just far enough to hold both of today's reports.
    await letGo();
    await look(45.5800, -122.7400, 18);
    i = await tap(30);
    assert.equal(i.zoom, 16, 'the closest zoom that shows both');
    assert.deepEqual([await open(signToday), await open(shared)], [true, true]);

    // Zoomed in on a street with one of today's two reports in sight: the close-up is kept.
    await letGo();
    await look(signToday[0], signToday[1], 17);
    assert.deepEqual([await open(signToday), await open(shared)], [true, false]);
    before = (await info(s.page)).centre;
    i = await tap(30);
    assert.equal(i.zoom, 17);
    assert.deepEqual(i.centre, before, 'one pin in sight is enough when zoomed in');

    // At the opening zoom the whole day is wanted: with only one of the two in sight, the map slides to show both.
    await letGo();
    await look(45.5776, -122.6615, 13);
    assert.deepEqual([await open(signToday), await open(shared)], [true, false]);
    i = await tap(30);
    assert.equal(i.zoom, 13);
    assert.deepEqual([await open(signToday), await open(shared)], [true, true]);

    // A big day with two stragglers: the map goes to where most of it is and does not zoom out to chase the rest.
    i = await tap(25);
    assert.equal(i.count, '8 of 12 reports');
    assert.equal(i.zoom, 13, 'six of eight is enough to stay at this zoom');
    for (const spot of cluster) assert.equal(await open(spot), true, 'cluster report in view: ' + spot);
    for (const spot of stragglers) assert.equal(await open(spot), false);
    await shot(s.page, '25-chart-day-brought-into-view');
    before = i.centre;
    await cols.nth(25).tap();
    await cols.nth(25).tap();
    await settle(s.page);
    assert.deepEqual((await info(s.page)).centre, before, 'picking it again with most of it in view moves nothing');
    assert.deepEqual(s.problems, []);
    await s.context.close();
    sheet().rows.splice(1);
    for (const row of keep) sheet().rows.push(row);
    srv.state.env.call('refreshMapNow');
  });

  await step('chart: holds its place while the first list loads, so the panel does not jump', async () => {
    srv.state.mode = 'slow';
    const s = await newPage(browser, base);
    assert.equal(await s.page.locator('#count').innerText(), 'Loading reports…');
    let c = await chart(s.page);
    assert.equal(c.gone, false);
    assert.deepEqual(c.heights, bars(31, 4, []), 'an empty month of days to start');
    assert.match(c.label, /Loading\.$/);
    const waiting = (await info(s.page)).insets.bottom;
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent), null, { timeout: 15000 });
    srv.state.mode = 'ok';
    await settle(s.page);
    c = await chart(s.page);
    assert.ok(c.heights.some(h => h > 0), 'bars arrive with the list');
    assert.match(c.label, /\d+ reports\. The table after this chart lists them\. Each row has a button/);
    assert.equal((await info(s.page)).insets.bottom, waiting);
    assert.deepEqual(s.problems, []);
    await s.context.close();
  });

  await step('chart: a long history switches to one bar per week', async () => {
    sheet().rows.push(['rold001', '2026-12-06 10:00:00', 'flat_tire', pacific(75), '', '', 45.5300, -122.6400, 'dseed00000', '']);
    srv.state.env.call('refreshMapNow');
    const s = await newPage(browser, base, { device: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } });
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
    const total = (await info(s.page)).reports;
    let c = await chart(s.page);
    assert.equal(c.title, 'Reports by week');
    assert.equal(c.heights.length, 11, '76 days fold into 11 weeks');
    assert.deepEqual(c.table[0], [`${short(76)} to ${short(70)}`, '1']);
    assert.equal(c.table.reduce((sum, row) => sum + Number(row[1]), 0), total);
    assert.equal(c.labels[0].text, short(6), 'the newest bar is labeled with the day its week starts');
    labelsFit(c);
    assert.equal(c.label, `Bar chart: reports by week, ${short(76)} to ${short(0)}. ${total} reports. The table after this chart lists them. Each row has a button that shows only its reports on the map.`);
    await s.page.locator('.trend-col').nth(0).hover();
    assert.equal((await chart(s.page)).note, `1 report from ${short(76)} to ${short(70)}`);
    await settle(s.page);
    await shot(s.page, '23-desktop-chart-weekly');

    // The pointer is still on that bar. A refresh that changes its count keeps it picked and updates the line.
    sheet().rows.push(['rold002', '2026-12-06 10:00:00', 'flat_tire', pacific(72), '', '', 45.5310, -122.6400, 'dseed00000', '']);
    srv.state.env.call('refreshMapNow');
    await s.page.evaluate(() => window.__spikeMap.load(true));
    await s.page.waitForFunction(n => window.__spikeMap.state.reports.length === n + 1, total);
    await s.page.waitForTimeout(150);
    c = await chart(s.page);
    assert.deepEqual(c.on, [0]);
    assert.equal(c.note, `2 reports from ${short(76)} to ${short(70)}`);

    // Click it: that week's two reports are the only ones on the map.
    await s.page.locator('.trend-col').nth(0).click();
    c = await chart(s.page);
    assert.equal(c.pill, `Only ${short(76)} to ${short(70)}`);
    assert.equal(c.pillLabel, `Only ${short(76)} to ${short(70)} is on the map. Show every date again`);
    const week = await info(s.page);
    assert.equal(week.count, `2 of ${total + 1} reports`);
    assert.equal(week.signs + week.ringReports, 2);
    await settle(s.page);
    await shot(s.page, '23b-desktop-week-picked');

    await s.page.locator('.seg label', { hasText: 'Past month' }).click();
    c = await chart(s.page);
    assert.equal(c.title, 'Reports by day');
    assert.equal(c.heights.length, 31);
    assert.deepEqual([c.on, c.held, c.pill], [[], [], null], 'a new range starts with nothing picked');
    // Out of the month: the two old rows and the forty-day-old seed. `total` was counted before the second old row arrived.
    assert.equal((await info(s.page)).count, (total - 2) + ' reports', 'everything in the past month is back');
    assert.deepEqual(s.problems, []);
    await s.context.close();
    const rows = sheet().rows;
    for (const id of ['rold001', 'rold002']) rows.splice(rows.findIndex(r => r[0] === id), 1);
    srv.state.env.call('refreshMapNow');
  });

  await step('chart: a quiet range keeps its frame and shows an empty baseline', async () => {
    const keep = sheet().rows.splice(1);
    sheet().rows.push(['rquiet1', '2026-12-06 10:00:00', 'flat_tire', pacific(12), '', '', 45.5300, -122.6400, 'dseed00000', '']);
    srv.state.env.call('refreshMapNow');
    const s = await newPage(browser, base);
    await s.page.waitForFunction(() => /report$/.test(document.querySelector('#count').textContent));
    const tall = (await info(s.page)).insets.bottom;
    await s.page.locator('.seg label', { hasText: 'Past week' }).tap();
    assert.equal((await info(s.page)).count, 'None in this range');
    const c = await chart(s.page);
    assert.equal(c.gone, false);
    assert.deepEqual(c.heights, bars(8, 4, []));
    assert.equal(c.note, '');
    assert.equal(c.tableShown, false);
    assert.equal(c.label, `Bar chart: reports by day, ${short(7)} to ${short(0)}. No reports.`);
    assert.equal((await info(s.page)).insets.bottom, tall, 'the panel does not jump when a range is empty');
    await settle(s.page);
    await shot(s.page, '24-chart-quiet-week');
    assert.deepEqual(s.problems, []);
    await s.context.close();
    sheet().rows.splice(1);
    for (const row of keep) sheet().rows.push(row);
    srv.state.env.call('refreshMapNow');
  });

  await step('with motion allowed, the same add flow still lands on the chosen spot', async () => {
    const s = await newPage(browser, base, { motion: true });
    await s.page.locator('#addBtn').tap();
    await s.page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5462, -122.6614), 17));
    await s.page.waitForTimeout(900);
    await s.page.locator('#setSpotBtn').tap();
    await s.page.waitForTimeout(900);
    const i = await info(s.page);
    assert.equal(i.view, 'details');
    near(i.pin[0], 45.5462, 0.00003, 'lat');
    near(i.pin[1], -122.6614, 0.00003, 'lng');
    assert.deepEqual(s.problems, []);
    await s.context.close();
  });

  await browser.close();
  await srv.close();
  const failed = results.filter(r => r[0] !== 'ok');
  console.log(`\n${results.length - failed.length} of ${results.length} steps passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(err => { console.error(err); process.exit(2); });
