// Proxy do "Importar por link" do plugin easyHTML (Cloudflare Worker).
//
// Por que existe: o plugin roda num iframe do Figma e o navegador bloqueia a
// leitura de páginas de outros domínios que não enviam cabeçalhos CORS (a
// maioria dos sites). Este Worker baixa a página no servidor e devolve com
// Access-Control-Allow-Origin: *.
//
//   GET /?url=<url>            → o arquivo como está (HTML, CSS, imagem, fonte)
//   GET /?url=<url>&render=1   → a página aberta num Chrome real (Browser
//                                Rendering): o DOM depois do JavaScript, com
//                                lazy-load disparado e scripts removidos.
//                                Se o navegador não estiver disponível, cai
//                                para o download simples (X-Rendered: 0).
//
// Deploy: veja proxy/README.md (um comando: npm run deploy).
//
// Segurança: só GET para http(s), bloqueia hosts de rede privada e limita o
// tamanho da resposta. Opcional: ALLOWED_ORIGINS (vírgulas) em wrangler.toml.

import puppeteer from '@cloudflare/puppeteer';

const MAX_BYTES = 15 * 1024 * 1024;
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$|0\.0\.0\.0|\[?f[cd][0-9a-f]{2}:)/i;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const RENDER_CACHE_SECONDS = 600;

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': !allowed.length ? '*' : (allowed.includes(origin) ? origin : allowed[0]),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'X-Final-Url, X-Rendered',
  };
}

function text(body, status, cors) {
  return new Response(body, { status, headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors) });
}

/** Opens the page in Browser Rendering and returns the DOM after JavaScript. */
async function renderPage(env, url) {
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' });
    await page.setViewport({ width: 1440, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    // Scroll to the bottom and back so lazy-loaded images and sections load.
    await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const max = Math.min(document.documentElement.scrollHeight, 30000);
      for (let y = 0; y < max; y += 700) { window.scrollTo(0, y); await wait(100); }
      window.scrollTo(0, 0);
      await wait(400);
    });
    const html = await page.evaluate(() => {
      // The plugin re-renders this HTML without running scripts, so drop them
      // and make lazy images point at their real sources.
      document.querySelectorAll('script, noscript[data-ssr-ignore]').forEach((s) => s.remove());
      document.querySelectorAll('img').forEach((img) => {
        if (img.currentSrc && !img.getAttribute('src')) img.setAttribute('src', img.currentSrc);
        img.removeAttribute('loading');
      });
      const dt = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>' : '<!DOCTYPE html>';
      return dt + '\n' + document.documentElement.outerHTML;
    });
    return { html, finalUrl: page.url() };
  } finally {
    await browser.close();
  }
}

async function plainFetch(url, request) {
  return fetch(url.href, {
    redirect: 'follow',
    headers: {
      'User-Agent': UA,
      'Accept': request.headers.get('Accept') || '*/*',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'GET') return text('Method not allowed', 405, cors);

    const params = new URL(request.url).searchParams;
    const target = params.get('url');
    if (!target) return text('easyHTML proxy OK. Use ?url=https://exemplo.com', 200, cors);
    let url;
    try { url = new URL(target); } catch (e) { return text('Parâmetro ?url= inválido', 400, cors); }
    if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname)) return text('URL não permitida', 400, cors);

    if (params.get('render') === '1' && env.BROWSER) {
      const cacheKey = new Request('https://easyhtml-render.cache/' + encodeURIComponent(url.href));
      const cached = await caches.default.match(cacheKey);
      if (cached) return cached;
      try {
        const { html, finalUrl } = await renderPage(env, url.href);
        const res = new Response(html, {
          headers: Object.assign({
            'Content-Type': 'text/html; charset=utf-8',
            'X-Final-Url': finalUrl,
            'X-Rendered': '1',
            'Cache-Control': 'public, max-age=' + RENDER_CACHE_SECONDS,
          }, cors),
        });
        ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
        return res;
      } catch (e) {
        // Daily browser quota used up, timeout, etc.: fall back to a plain download.
        console.log('render failed, falling back:', e && e.message);
      }
    }

    let upstream;
    try { upstream = await plainFetch(url, request); } catch (e) { return text('Falha ao baixar: ' + (e && e.message), 502, cors); }
    const len = Number(upstream.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return text('Resposta muito grande', 413, cors);

    const headers = new Headers(cors);
    const type = upstream.headers.get('content-type');
    if (type) headers.set('Content-Type', type);
    headers.set('X-Final-Url', upstream.url);
    headers.set('X-Rendered', '0');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
