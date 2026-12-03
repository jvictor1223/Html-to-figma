'use strict';
/*
 * End-to-end harness: the real ui.html in Chromium + the real code.js in the
 * simulated Figma sandbox, wired together the way Figma wires them.
 *
 *   host page (http://127.0.0.1:PORT/__host)  ≈ figma.com
 *     └─ <iframe src="data:text/html,…ui.html">   origin "null", like Figma's plugin UI
 *        (NOT a sandbox attribute: sandbox flags propagate to the render iframe
 *        ui.html creates, which would then be cross-origin and unreadable;
 *        the plugin demonstrably reads it inside Figma)
 *          parent.postMessage({pluginMessage}) ──► sim.deliverToPlugin(msg) (code.js handlers)
 *     ◄── figma.ui.postMessage(msg) ── iframe receives {data:{pluginMessage}}
 *
 * A local HTTP server plays "the internet": /cors/* answers with
 * Access-Control-Allow-Origin, /nocors/* without it (like most real sites),
 * /proxy?url= behaves like the Cloudflare worker (adds CORS + X-Final-Url).
 * CDN URLs the UI loads (pdf.js, Tailwind) are answered from disk when a local
 * copy exists, otherwise blocked (as on a network without them).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium: pwChromium } = require('playwright');
// The bundled headless Chromium crashes on deep DOMs (200 nested divs) on
// Windows; the installed Chrome does not, and is what users have. Fall back
// to the bundled one when Chrome is not installed.
const chromium = {
  launch: (opts = {}) => pwChromium.launch({ ...opts, channel: 'chrome' }).catch(() => pwChromium.launch(opts)),
};
const { loadPlugin, ROOT } = require('./sandbox');

const FIX = path.join(__dirname, 'fixtures');
const MIME = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json', '.pdf': 'application/pdf', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };

function startServer(extraRoutes = {}) {
  return new Promise(resolve => {
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://x');
      const send = (code, body, headers = {}) => { res.writeHead(code, headers); res.end(body); };
      try {
        if (extraRoutes[u.pathname]) return extraRoutes[u.pathname](req, res, u);
        if (u.pathname === '/__host') return send(200, HOST_HTML, { 'content-type': 'text/html' });
        if (u.pathname === '/proxy') {
          const target = u.searchParams.get('url');
          let t = new URL(target);
          if (t.host !== req.headers.host) return send(502, 'proxy: external host blocked in tests', { 'access-control-allow-origin': '*' });
          // Follow redirects like the worker does.
          let p = t.pathname, hops = 0;
          while (p.startsWith('/redirect') && hops++ < 5) { t = new URL(new URL(t).searchParams.get('to'), t); p = t.pathname; }
          const file = fileFor(p);
          if (!file) return send(404, 'not found', { 'access-control-allow-origin': '*' });
          return send(200, fs.readFileSync(file), { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'X-Final-Url', 'x-final-url': t.href });
        }
        if (u.pathname.startsWith('/redirect')) return send(302, '', { location: u.searchParams.get('to'), 'access-control-allow-origin': '*' });
        if (u.pathname.startsWith('/status/')) return send(+u.pathname.split('/')[2], 'status', { 'access-control-allow-origin': '*' });
        if (u.pathname.startsWith('/slow/')) { await new Promise(r => setTimeout(r, +u.searchParams.get('ms') || 15000)); }
        const file = fileFor(u.pathname);
        if (!file) return send(404, 'not found', u.pathname.startsWith('/cors/') ? { 'access-control-allow-origin': '*' } : {});
        const headers = { 'content-type': u.searchParams.get('ct') || MIME[path.extname(file)] || 'application/octet-stream' };
        if (u.pathname.startsWith('/cors/')) headers['access-control-allow-origin'] = '*';
        send(200, fs.readFileSync(file), headers);
      } catch (e) { send(500, String(e)); }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, base: 'http://127.0.0.1:' + srv.address().port }));
  });
}
function fileFor(p) {
  const rel = decodeURIComponent(p).replace(/^\/(cors|nocors|slow)\//, '/').replace(/^\/+/, '');
  const f = path.join(FIX, rel);
  if (!f.startsWith(FIX)) return null;
  return fs.existsSync(f) && fs.statSync(f).isFile() ? f : null;
}

const HOST_HTML = `<!doctype html><html><body style="margin:0">
<iframe id="plugin" style="width:520px;height:640px;border:0"></iframe>
<script>
function enc(v){ if (v instanceof Uint8Array) { let s=''; for (let i=0;i<v.length;i+=0x8000) s+=String.fromCharCode.apply(null, v.subarray(i,i+0x8000)); return {__u8: btoa(s)}; }
  if (Array.isArray(v)) return v.map(enc); if (v && typeof v==='object') { const o={}; for (const k in v) o[k]=enc(v[k]); return o; } return v; }
function dec(v){ if (v && typeof v==='object' && typeof v.__u8==='string') { const b=atob(v.__u8); const u=new Uint8Array(b.length); for(let i=0;i<b.length;i++) u[i]=b.charCodeAt(i); return u; }
  if (Array.isArray(v)) return v.map(dec); if (v && typeof v==='object') { const o={}; for (const k in v) o[k]=dec(v[k]); return o; } return v; }
const frame = document.getElementById('plugin');
window.addEventListener('message', e => {
  if (e.source !== frame.contentWindow) return;           // Figma ignores other senders
  if (!e.data || !('pluginMessage' in e.data)) return;
  window.__toPlugin(enc(e.data.pluginMessage));
});
window.__toUi = m => frame.contentWindow.postMessage({ pluginMessage: dec(m), pluginId: 'sim' }, '*');
window.__load = html => { frame.src = 'data:text/html;charset=utf-8;base64,' + btoa(unescape(encodeURIComponent(html))); };
</script></body></html>`;

function encNode(v) {
  if (v instanceof Uint8Array) return { __u8: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map(encNode);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = encNode(v[k]); return o; }
  return v;
}
function decNode(v) {
  if (v && typeof v === 'object' && typeof v.__u8 === 'string') return new Uint8Array(Buffer.from(v.__u8, 'base64'));
  if (Array.isArray(v)) return v.map(decNode);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = decNode(v[k]); return o; }
  return v;
}

function localCdnFile(url) {
  const m = /cdnjs\.cloudflare\.com\/ajax\/libs\/pdf\.js\/[^/]+\/(pdf(?:\.worker)?\.min\.js)$/.exec(url);
  if (m) {
    for (const dir of [process.env.PDFJS_DIR, path.join(__dirname, '.cache', 'pdfjs-dist')].filter(Boolean)) {
      const f = path.join(dir, 'build', m[1]);
      if (fs.existsSync(f)) return f;
    }
  }
  return null;
}

/**
 * Opens the plugin. Returns a session object with helpers.
 * opts: { settings, fonts, command, selectionAfterLoad, planModesPerCollection }
 */
async function openPlugin(browser, server, opts = {}) {
  const storage = {};
  if (opts.settings) storage['easyhtml-settings-v1'] = opts.settings;
  const sim = loadPlugin({ clientStorage: storage, fonts: opts.fonts, command: opts.command, planModesPerCollection: opts.planModesPerCollection });
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const logs = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') logs.push(m.type() + ': ' + m.text().slice(0, 300)); });
  page.on('pageerror', e => logs.push('pageerror: ' + e.message));
  const blocked = [];
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, async route => {
    const url = route.request().url();
    const f = localCdnFile(url);
    if (f) return route.fulfill({ status: 200, body: fs.readFileSync(f), headers: { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' } });
    blocked.push(url);
    return route.abort('internetdisconnected');
  });
  let pending = Promise.resolve();
  await page.exposeFunction('__toPlugin', m => {
    const msg = decNode(m);
    pending = pending.then(() => sim.deliverToPlugin(msg));
    return null;
  });
  sim.onUiMessage = msg => { page.evaluate(m => window.__toUi(m), encNode(msg)).catch(() => {}); };
  await page.goto(server.base + '/__host');
  const html = fs.readFileSync(path.join(ROOT, 'ui.html'), 'utf8');
  await page.evaluate(h => window.__load(h), html);
  let frame = null;
  for (let i = 0; i < 100 && !frame; i++) {
    frame = page.frames().find(f => f !== page.mainFrame());
    if (!frame) await page.waitForTimeout(50);
  }
  await frame.waitForSelector('#import-btn', { state: 'attached' });
  // code.js ran at load; Figma fires 'run' after showUI.
  sim.emit('run', { command: opts.command || '', parameters: opts.parameters });
  await waitFor(() => sim.uiOut.some(m => m.type === 'settings'), 10000, 'UI never asked for settings');

  const s = {
    sim, page, frame, logs, blocked,
    async waitReady(timeout = 90000) {
      await frame.waitForFunction(() => /prontos|Nenhum|Erro|erro|Não foi possível|Não consegui|não deixou|respondeu HTTP|inválido|falh/i.test(document.getElementById('progress-label').textContent), null, { timeout });
      return frame.textContent('#progress-label');
    },
    async importNow(timeout = 120000) {
      const before = sim.uiOut.length;
      await frame.click('#import-btn');
      await waitFor(() => sim.uiOut.slice(before).some(m => m.type === 'done' || m.type === 'error'), timeout, 'import never finished');
      await pending;
      return sim.uiOut.slice(before).find(m => m.type === 'done' || m.type === 'error');
    },
    async paste(htmlText, css) {
      await frame.click('#card-paste');
      await frame.evaluate(({ h, c }) => {
        const ta = document.getElementById('html-input');
        ta.value = h;
        if (c) document.getElementById('css-input').value = c;
        const dt = new DataTransfer(); dt.setData('text/plain', h);
        ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }, { h: htmlText, c: css || '' });
    },
    async file(paths) { await frame.setInputFiles('#file-input', paths); },
    async url(u) {
      await frame.click('#card-url');
      await frame.fill('#url-input', u);
      await frame.click('#url-go');
    },
    pending: () => pending,
  };
  return s;
}

async function waitFor(fn, timeout, msg) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeout) throw new Error(msg + ' (' + timeout + ' ms)');
    await new Promise(r => setTimeout(r, 50));
  }
}

module.exports = { startServer, openPlugin, waitFor, FIX, chromium };
