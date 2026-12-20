# PDX tire spike map

A public map where anyone can mark where they saw tire spikes (caltrops) on Portland-area roads, or where they think a flat tire came from. No accounts. Works in a phone browser.

**Live map:** https://krager21.github.io/pdx-spike-map/

## How it works

- The map page is a static site on GitHub Pages. It is `index.html` plus `config.js`.
- Reports are stored as rows in one Google Sheet. A small script attached to that sheet (`google-apps-script/Code.gs`) is the only way in. Visitors can add a row and read the list. They cannot edit or delete anything.
- Whoever owns the sheet moderates by editing it, including from the Google Sheets app on a phone.
- Under the map key, a small bar chart counts reports by the day they happened. It follows the same Past week, Past month, All buttons as the map. Press a bar and the map shows only that day, until the bar is pressed again. Phones with short screens skip the chart to leave room for the map.
- Every report gets a short code, such as `r4k2m9`. The person sees it right after adding, and anyone sees it by tapping the pin. The map takes no photo uploads. It points people to your discussion thread instead, where a photo plus the code ties it to a pin.

Until the sheet is connected, the page runs in preview mode: it works, shows a yellow "Preview only" strip, and saves nothing.

## Setup

You need a Google account and a computer. A phone browser will fight you on step 2.

### 1. Make the sheet

1. Go to [sheets.new](https://sheets.new). Name the spreadsheet anything, for example "Spike map reports".
2. In the menu, choose **Extensions > Apps Script**. A code editor opens in a new tab.
3. Delete what is in the editor. Paste in everything from [`google-apps-script/Code.gs`](google-apps-script/Code.gs). Click the save icon.

### 2. Publish the script

1. Click **Deploy > New deployment**.
2. Click the gear next to "Select type" and choose **Web app**.
3. Set **Execute as** to *Me*, and **Who has access** to *Anyone*.
4. Click **Deploy**. Google asks you to authorize the script. Pick your account. You will see a warning that Google hasn't verified the app. That is expected, because the app is your own unpublished script. Click **Advanced**, then **Go to (your project name)**, then **Allow**. The script only asks for access to this one spreadsheet.
5. Copy the **Web app URL**. It ends in `/exec`.

Back in the spreadsheet, two tabs now appear the first time the map loads: `reports` and `settings`. You can also create them right away from the script editor by choosing the `setup` function and clicking **Run**.

### 3. Connect the map

1. In this repository, open [`config.js`](config.js) and click the pencil icon.
2. Paste the Web app URL between the quotes after `apiUrl:`.
3. Optional: put your discussion thread's link in `contactUrl` (your Reddit post works). Pins then get a "Looks wrong?" link, and the confirmation screen sends photos there.
4. Click **Commit changes**. The live map picks it up in a minute or two. The yellow "Preview only" strip disappears.

### 4. Check GitHub Pages is on

In the repository: **Settings > Pages > Build and deployment**. Source should be *Deploy from a branch*, branch `main`, folder `/ (root)`.

## Moderating

Everything happens in the spreadsheet. Changes reach the map within about a minute.

| To do this | Do this in the sheet |
| --- | --- |
| Take a pin off the map | Type anything (for example `x`) in that row's `hide` cell |
| Put it back | Clear the `hide` cell |
| Remove it for good | Delete the row |
| Find a pin someone flagged | Each pin shows a report code like `r4k2m9`. Search the sheet for it |
| Clear out one troll | Their rows share the same `device` code. Filter on it and hide them all |
| Pause new reports | `settings` tab: set `accepting_reports` to `no` |
| Review reports before they show | `settings` tab: set `hold_new_reports` to `yes`. New rows arrive with `pending` in `hide`. Clear the cell to approve |
| Show a banner on the map | `settings` tab: type it in `notice` |

Built-in brakes, which you can change at the top of `Code.gs`:

- One phone or browser: 6 reports an hour, about 20 a day.
- Everyone together: 80 reports in 10 minutes.
- Pins outside the Portland metro area and dates in the future are refused.

If you change `Code.gs` later, publish it with **Deploy > Manage deployments > edit (pencil) > Version: New version > Deploy**. That keeps the same URL.

## What is stored

Each report is one row: a random report code, when it arrived, the type (`spikes_seen` or `flat_tire`), the day it happened, an optional time of day, whether spikes were still there, latitude and longitude, and a short `device` code.

- There are no names, no free text, no photos, and no accounts.
- Flat-tire pins are snapped to a grid of about half a block before they are saved.
- The `device` code is a scrambled version of a random number kept in the visitor's browser. It exists so one phone can't flood the map. It does not identify a person.

## What it leans on

- Basemap tiles from [OpenStreetMap](https://www.openstreetmap.org/copyright), under their [tile usage policy](https://operations.osmfoundation.org/policies/tiles/). That is fine for a neighborhood map. If those tiles can't be reached, the page switches to the City of Portland's public basemap on its own. To use a different provider, add `tiles: { url: "...", attribution: "..." }` to `config.js`.
- Street and cross-street search from the City of Portland's public PortlandMaps geocoder, with OpenStreetMap's Nominatim as a backup.
- [Leaflet](https://leafletjs.com) 1.9.4 for the map (BSD 2-Clause, in `vendor/leaflet`).
- [Overpass](https://overpassfont.org) for type (SIL Open Font License, in `fonts`).

## Tests

`tests/` holds unit tests for the sheet script (run against a stand-in for Google's runtime) and browser tests that drive the page at phone size against a local server.

```
cd tests
npm install
npx playwright install chromium
npm test
```

`npm run serve` starts the same local server at http://127.0.0.1:8765/ with an in-memory sheet, for trying changes by hand. It needs a network connection for real map tiles.
