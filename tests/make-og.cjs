// Renders the social preview card (og.png) with the same font and sign shapes as the page.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const font = fs.readFileSync(path.join(__dirname, '..', 'fonts', 'overpass-latin-wght-normal.woff2')).toString('base64');
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@font-face { font-family: Overpass; font-weight: 100 900; src: url(data:font/woff2;base64,${font}) format('woff2'); }
html, body { margin: 0; width: 1200px; height: 630px; }
body { background: #F5821F; font-family: Overpass, sans-serif; color: #22262A; display: grid; place-items: center; }
.sign { width: 1120px; height: 550px; background: #fff; border: 9px solid #22262A; border-radius: 44px; box-shadow: 0 0 0 9px #fff; box-sizing: border-box;
  display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
svg.mark { width: 190px; height: 190px; margin-bottom: 14px; }
h1 { margin: 0; font-size: 96px; font-weight: 850; letter-spacing: -1.5px; line-height: 1.05; }
p { margin: 14px 0 0; font-size: 39px; font-weight: 550; color: #3A4046; line-height: 1.25; }
.key { display: flex; gap: 44px; margin-top: 26px; font-size: 31px; font-weight: 700; }
.key span { display: flex; align-items: center; gap: 12px; }
.key svg { width: 42px; height: 42px; }
</style></head><body><div class="sign">
<svg class="mark" viewBox="0 0 48 48"><path d="M24 2.5 45.5 24 24 45.5 2.5 24Z" fill="#F5821F" stroke="#22262A" stroke-width="2.6" stroke-linejoin="round"/><path d="M24 7.6 40.4 24 24 40.4 7.6 24Z" fill="none" stroke="#22262A" stroke-width="1.3" stroke-linejoin="round"/><rect x="21.4" y="13" width="5.2" height="15.4" rx="2.6" fill="#22262A"/><circle cx="24" cy="33.6" r="3.1" fill="#22262A"/></svg>
<h1>PDX tire spike map</h1>
<p>See where spikes were reported on Portland roads.<br>Add your own in a few seconds. No account.</p>
<div class="key">
<span><svg viewBox="0 0 26 26"><path d="M13 2.9 23.1 13 13 23.1 2.9 13Z" fill="#F5821F" stroke="#22262A" stroke-width="1.8" stroke-linejoin="round"/><rect x="11.8" y="7.4" width="2.4" height="7.6" rx="1.2" fill="#22262A"/><circle cx="13" cy="17.7" r="1.45" fill="#22262A"/></svg>Spikes seen</span>
<span><svg viewBox="0 0 26 26"><circle cx="13" cy="13" r="8.4" fill="rgba(245,130,31,.38)" stroke="#22262A" stroke-width="3.4"/></svg>Flat tires</span>
</div></div></body></html>`;
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(__dirname, '..', 'og.png') });
  await browser.close();
  console.log('og.png written', fs.statSync(path.join(__dirname, '..', 'og.png')).size, 'bytes');
})();
