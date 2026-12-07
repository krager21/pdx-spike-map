// Local stand-in for GitHub Pages plus the Google Apps Script web app.
// The /exec endpoint runs the real Code.gs against the mock runtime and copies
// Apps Script's habit of answering with a redirect to a one-time "echo" address.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { loadScript } = require('./gas-mock.cjs');

const SITE = path.join(__dirname, '..');
const CODE = path.join(SITE, 'google-apps-script', 'Code.gs');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };

// ---- a tiny PNG encoder, to draw stand-in map tiles -------------------------
const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = buf => { let c = 0xFFFFFFFF; for (const b of buf) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) { const [r, g, b] = pixel(x, y); const o = y * (width * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// Looks roughly like OpenStreetMap's default style: pale blocks, white streets, one orange arterial, a park.
function mapTile(z, x, y) {
  const street = [255, 255, 255], edge = [208, 208, 204], land = [242, 239, 233], building = [217, 208, 201], park = [200, 250, 204], arterial = [252, 214, 164], arterialEdge = [215, 160, 100];
  const isPark = (x + y) % 5 === 0;
  return png(256, 256, (px, py) => {
    const ax = Math.abs(px - 128);
    if (ax <= 7) return ax === 7 ? arterialEdge : arterial;
    const mx = px % 64, my = py % 64;
    const sx = Math.min(mx, 64 - mx), sy = Math.min(my, 64 - my);
    if (sx <= 4 || sy <= 4) return (sx === 4 && sy > 4) || (sy === 4 && sx > 4) ? edge : street;
    if (isPark && px > 136 && py < 128) return park;
    if (sx > 12 && sy > 12 && ((px >> 4) + (py >> 4)) % 3 === 0) return building;
    return land;
  });
}

function createServer(opts = {}) {
  const env = loadScript(CODE, opts.script || {});
  const state = {
    env,
    config: { apiUrl: '/exec', title: 'PDX tire spike map', contactUrl: 'https://www.reddit.com/r/Portland/' },
    mode: 'ok',        // 'ok' | 'down' | 'slow'
    posts: [],
    echoes: new Map(),
    nextEcho: 1
  };
  const tileCache = new Map();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, type, body, extra = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra }); res.end(body); };

    if (url.pathname === '/config.js') {
      return send(200, TYPES['.js'], 'window.SPIKE_MAP_CONFIG = ' + JSON.stringify(state.config) + ';');
    }
    if (url.pathname === '/tile') {
      const key = (Number(url.searchParams.get('x')) + Number(url.searchParams.get('y'))) % 5 === 0 ? 'park' : 'plain';
      if (!tileCache.has(key)) tileCache.set(key, mapTile(0, key === 'park' ? 0 : 1, 0));
      return send(200, 'image/png', tileCache.get(key));
    }
    if (url.pathname === '/exec') {
      if (state.mode === 'down') return send(500, 'text/plain', 'down');
      const finish = text => {
        const id = String(state.nextEcho++);
        state.echoes.set(id, text);
        const go = () => { res.writeHead(302, { Location: '/echo?id=' + id, 'Access-Control-Allow-Origin': '*' }); res.end(); };
        state.mode === 'slow' ? setTimeout(go, 1500) : go();
      };
      if (req.method === 'GET') return finish(env.call('doGet', { parameter: {} }).getContent());
      if (req.method === 'POST') {
        let body = '';
        req.on('data', d => { body += d; });
        req.on('end', () => {
          state.posts.push({ body, type: req.headers['content-type'] });
          finish(env.call('doPost', { postData: { contents: body, type: req.headers['content-type'] } }).getContent());
        });
        return;
      }
      return send(405, 'text/plain', 'no');
    }
    if (url.pathname === '/echo') {
      const text = state.echoes.get(url.searchParams.get('id'));
      state.echoes.delete(url.searchParams.get('id'));
      if (text == null) return send(404, 'text/plain', 'gone');
      return send(200, 'application/json', text, { 'Access-Control-Allow-Origin': '*' });
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(SITE, rel);
    if (!file.startsWith(SITE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(404, 'text/plain', 'not found');
    send(200, TYPES[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file));
  });

  return { server, state, listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))), close: () => new Promise(r => server.close(r)) };
}

module.exports = { createServer, mapTile };

if (require.main === module) {
  const s = createServer();
  s.server.listen(8765, '127.0.0.1', () => console.log('http://127.0.0.1:8765/'));
}
