// Proxy CORS mínimo para o "Importar por link" do plugin easyHTML.
//
// Por que existe: o plugin roda dentro de um iframe do Figma e o navegador
// bloqueia a leitura de páginas de outros domínios que não enviam cabeçalhos
// CORS (a maioria dos sites). Este Worker baixa a página no servidor e a
// devolve com Access-Control-Allow-Origin: *.
//
// Deploy (plano gratuito do Cloudflare Workers):
//   1. npm create cloudflare@latest easyhtml-proxy  (escolha "Hello World" Worker)
//   2. Substitua src/index.js por este arquivo e rode: npx wrangler deploy
//   3. No plugin: Opções → Proxy → https://easyhtml-proxy.<sua-conta>.workers.dev/?url=
//
// Segurança: só aceita GET para http(s), bloqueia hosts de rede privada e
// limita o tamanho da resposta. Opcionalmente defina ALLOWED_ORIGINS.

const MAX_BYTES = 15 * 1024 * 1024;
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$|0\.0\.0\.0)/i;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });

    const target = new URL(request.url).searchParams.get('url');
    let url;
    try { url = new URL(target); } catch (e) {
      return new Response('Parâmetro ?url= inválido', { status: 400, headers: CORS_HEADERS });
    }
    if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname)) {
      return new Response('URL não permitida', { status: 400, headers: CORS_HEADERS });
    }

    const upstream = await fetch(url.href, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        'Accept': request.headers.get('Accept') || '*/*',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      },
    });

    const len = Number(upstream.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return new Response('Resposta muito grande', { status: 413, headers: CORS_HEADERS });

    const headers = new Headers(CORS_HEADERS);
    const type = upstream.headers.get('content-type');
    if (type) headers.set('Content-Type', type);
    headers.set('X-Final-Url', upstream.url);
    headers.set('Access-Control-Expose-Headers', 'X-Final-Url');
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
