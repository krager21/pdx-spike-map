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
  const m = window.__spikeMap, pin = m.pinLatLng();
  return { zoom: m.map.getZoom(), pin: [pin.lat, pin.lng], view: m.state.view, shown: m.state.shown, reports: m.state.reports.length,
    signs: document.querySelectorAll('.sign-icon').length, count: document.querySelector('#count').textContent,
    insets: m.state.insets, pinPx: m.state.pin };
});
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
    assert.ok(i.insets.bottom > 150 && i.insets.bottom < 240, 'panel height ' + i.insets.bottom);
    near(i.pinPx.x, 195, 1, 'pin x');
    near(i.pinPx.y, i.insets.top + (844 - i.insets.top - i.insets.bottom) / 2, 1, 'pin y');
  });

  await step('range filter', async () => {
    await page.locator('.seg label', { hasText: 'Past week' }).tap();
    assert.equal((await info(page)).count, '7 reports');
    await page.locator('.seg label', { hasText: 'Past month' }).tap();
    assert.equal((await info(page)).count, '10 reports');
    await page.locator('.seg label', { hasText: 'All' }).tap();
    assert.equal((await info(page)).count, '11 reports');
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
    await shot(s.page, '16-load-failed');
    srv.state.mode = 'ok';
    await s.page.locator('#count button').tap();
    await s.page.waitForFunction(() => /reports$/.test(document.querySelector('#count').textContent));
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
    await s.page.evaluate(() => window.__spikeMap.showAt(L.latLng(45.5441, -122.66152), 14));
    await settle(s.page);
    await shot(s.page, '21-desktop');
    await s.page.locator('#addBtn').click();
    await settle(s.page);
    await shot(s.page, '22-desktop-place');
    assert.deepEqual(s.problems, []);
    await s.context.close();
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
