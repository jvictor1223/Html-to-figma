// Servidores de teste: origem A (site "logado") e origem B (CDN cross-origin, sem CORS).
const http = require('http');
const zlib = require('zlib');

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const IMAGES = {
  '/img/a.png': png(40, 40, [220, 40, 40]),
  '/img/a2.png': png(80, 80, [220, 40, 40]),
  '/img/bg.png': png(8, 8, [40, 200, 80]),
  '/img/lazy.png': png(40, 40, [240, 200, 0]),
  '/private.png': png(40, 40, [128, 0, 200]),
};
const B_IMAGES = {
  '/img/b.png': png(40, 40, [30, 100, 230]),
  '/img/b-bg.png': png(8, 8, [250, 150, 0]),
};

function pageA(B) {
  return `<!DOCTYPE html>
<html lang="pt-BR" class="dark-mode" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="img-src 'self' ${B}">
  <title>Página de teste</title>
  <link rel="stylesheet" href="${B}/css/style.css">
  <link rel="stylesheet" href="/local.css">
  <link rel="preload" href="/img/a.png" as="image">
  <style id="cssinjs"></style>
  <style>
    body { font-family: sans-serif; margin: 0; padding: 16px; background: #fafafa; }
    .box { padding: 8px; margin: 8px 0; border: 1px solid #ccc; }
    my-card { display: block; }
  </style>
  <script>window.shouldNotRun = true;</script>
</head>
<body class="logged-in">
  <h1 class="xorigin" id="title">Cross-origin CSS</h1>
  <p class="imported">Imported via @import</p>
  <p class="local-css box">Local CSS with background image</p>
  <div class="injected box">CSS-in-JS (insertRule)</div>
  <div class="adopted box">adoptedStyleSheets</div>
  <div id="wrap" class="box"><span id="inner">inner (↑ seleciona o pai)</span></div>
  <p>
    <img id="img-a" src="/img/a.png" srcset="/img/a.png 1x, /img/a2.png 2x" width="40" height="40">
    <img id="img-b" src="${B}/img/b.png" width="40" height="40">
    <img id="img-private" src="/private.png" width="40" height="40">
  </p>
  <form action="/send">
    <input id="name" name="name">
    <input id="pw" type="password">
    <input id="cb" type="checkbox">
    <select id="sel"><option value="a">a</option><option value="b">b</option></select>
    <textarea id="ta"></textarea>
  </form>
  <canvas id="cv" width="60" height="30"></canvas>
  <my-card></my-card>
  <iframe id="same" src="/frame.html" width="300" height="80"></iframe>
  <iframe id="cross" src="${B}/frame.html" width="300" height="80"></iframe>
  <button id="btn" onclick="alert(1)">Botão</button>
  <a id="link" href="page2.html">link relativo</a>
  <a id="jslink" href="javascript:alert(1)">js link</a>
  <svg width="20" height="20"><defs><circle id="dot" cx="10" cy="10" r="8" fill="red"/></defs><use href="#dot"/></svg>
  <div style="height: 1600px; background: url('/img/bg.png') repeat-x;"></div>
  <img id="img-lazy" loading="lazy" src="/img/lazy.png" width="40" height="40">
  <script>
    document.getElementById('cssinjs').sheet.insertRule('.injected { color: rgb(70, 80, 90); }', 0);
    const s = new CSSStyleSheet();
    s.replaceSync('.adopted { color: rgb(100, 110, 120); }');
    document.adoptedStyleSheets = [s];
    const ctx = document.getElementById('cv').getContext('2d');
    ctx.fillStyle = 'rgb(0, 160, 0)'; ctx.fillRect(0, 0, 60, 30);
    customElements.define('my-card', class extends HTMLElement {
      constructor() {
        super();
        const r = this.attachShadow({ mode: 'open' });
        r.innerHTML = '<style>.in { color: rgb(5, 6, 7); }</style><span class="in">Shadow content</span> <b class="pick-me">deep</b>';
        const sh = new CSSStyleSheet(); sh.replaceSync('.in { font-weight: 700; }');
        r.adoptedStyleSheets = [sh];
      }
    });
  </script>
</body>
</html>`;
}

const FRAME_A = `<!DOCTYPE html><html><head><style>body{margin:0;background:rgb(255,240,200)}</style></head>
<body><p id="fp">Frame content</p><img src="/img/a.png" width="20" height="20"></body></html>`;

const PAGE2 = `<!DOCTYPE html><html><head><title>Tela 2</title><style>body{background:#eef}</style></head>
<body><h1 id="h">Tela 2</h1><script>window.go = (n) => { history.pushState({}, '', '/step-' + n); document.getElementById('h').textContent = 'Passo ' + n; };</script></body></html>`;

function start(port) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(port || 0, '127.0.0.1', () => resolve(srv));
    function handler(req, res) { srv.emit('easyhtml-req', req, res); }
  });
}

async function startServers() {
  const a = await start();
  const b = await start();
  const A = `http://127.0.0.1:${a.address().port}`;
  const B = `http://localhost:${b.address().port}`;
  a.on('easyhtml-req', (req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/' || url === '/index.html') return send(res, 200, 'text/html; charset=utf-8', pageA(B));
    if (url === '/local.css') return send(res, 200, 'text/css', '.local-css { color: rgb(1, 2, 3); background-image: url(img/bg.png); }');
    if (url === '/frame.html') return send(res, 200, 'text/html', FRAME_A);
    if (url === '/page2.html' || url.startsWith('/step-')) return send(res, 200, 'text/html', PAGE2);
    if (url === '/private.png') {
      if (!/(^|;\s*)session=ok/.test(req.headers.cookie || '')) return send(res, 403, 'text/plain', 'forbidden');
      return send(res, 200, 'image/png', IMAGES[url]);
    }
    if (IMAGES[url]) return send(res, 200, 'image/png', IMAGES[url]);
    send(res, 404, 'text/plain', 'not found');
  });
  b.on('easyhtml-req', (req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/css/style.css') return send(res, 200, 'text/css', '@import "imported.css" screen;\n.xorigin { color: rgb(10, 20, 30); background: url(../img/b-bg.png) repeat-x; }');
    if (url === '/css/imported.css') return send(res, 200, 'text/css', '.imported { color: rgb(40, 50, 60); }');
    if (url === '/frame.html') return send(res, 200, 'text/html', '<p>cross-origin frame</p>');
    if (B_IMAGES[url]) return send(res, 200, 'image/png', B_IMAGES[url]);
    send(res, 404, 'text/plain', 'not found');
  });
  return {
    A, B,
    close: () => Promise.all([a, b].map((s) => new Promise((r) => { s.closeAllConnections && s.closeAllConnections(); s.close(() => r()); }))),
  };
}

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

module.exports = { startServers };
