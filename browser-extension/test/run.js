// Testes de ponta a ponta da extensão (Chromium + Playwright).
// Uso: node browser-extension/test/run.js
// Variável opcional EASYHTML_TEST_OUT: pasta para screenshots e bundles gerados.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { chromium } = require('playwright');
const { startServers } = require('./fixtures');

const EXT = path.resolve(__dirname, '..');
const OUT = process.env.EASYHTML_TEST_OUT || path.join(os.tmpdir(), 'easyhtml-ext-test');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond || !detail ? '' : '  → ' + detail));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 10000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

function between(html, re) { const m = html.match(re); return m ? m[0] : ''; }

async function main() {
  const srv = await startServers();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyhtml-profile-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    acceptDownloads: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extId = sw.url().split('/')[2];
    console.log('Extensão carregada:', extId);

    // "Login": cookie de sessão da origem A (a imagem /private.png exige)
    await context.addCookies([{ name: 'session', value: 'ok', url: srv.A }]);

    const page = await context.newPage();
    await page.goto(srv.A + '/index.html', { waitUntil: 'load' });
    await page.fill('#name', 'Maria Silva');
    await page.fill('#pw', 'segredo');
    await page.check('#cb');
    await page.selectOption('#sel', 'b');
    await page.fill('#ta', 'Texto digitado');
    await page.screenshot({ path: path.join(OUT, 'original.png') });

    const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url: url + '/*' }))[0].id, srv.A);

    // ───────── 1. Página inteira ─────────
    console.log('\n[1] Captura de página inteira');
    const t0 = Date.now();
    const full = await sw.evaluate(async (id) => {
      const r = await self.easyhtml.captureFull(id, { autoScroll: true });
      const last = await self.easyhtml.getLast();
      return { r, json: last.json };
    }, tabId);
    console.log('  tempo:', Date.now() - t0, 'ms; tamanho:', full.r.meta.size, 'bytes; stats:', JSON.stringify(full.r.stats));
    fs.writeFileSync(path.join(OUT, 'page.easyhtml.json'), full.json);
    const bundle = JSON.parse(full.json);
    const p = bundle.pages[0];
    const html = p.html;
    check('bundle: format/version/source/kind', bundle.format === 'easyhtml-capture' && bundle.version === 1 && bundle.source === 'extension' && bundle.kind === 'page');
    check('página: campos obrigatórios', p.id === 'c1' && p.url === srv.A + '/index.html' && p.title === 'Página de teste' && p.viewport.width > 0 && p.viewport.height === 800 && typeof p.devicePixelRatio === 'number' && p.scroll && ['light', 'dark'].includes(p.colorScheme) && p.selection === false && p.capturedAt, JSON.stringify({ ...p, html: undefined }));
    check('viewport.width = clientWidth (sem barra de rolagem)', p.viewport.width === await page.evaluate(() => document.documentElement.clientWidth), p.viewport.width);
    check('sem _stats no bundle', !('_stats' in p));
    check('sem <script>', !/<script/i.test(html));
    check('sem atributos on*', !/\sonclick=/i.test(html));
    check('sem javascript: em href', !/javascript:/i.test(html));
    check('sem <link rel=stylesheet/preload>', !/<link[^>]+rel="(stylesheet|preload)"/i.test(html));
    check('sem meta CSP', !/Content-Security-Policy/i.test(html));
    check('<base href> é o primeiro filho do <head>', new RegExp('<head><base href="' + srv.A.replace(/\./g, '\\.') + '/index\\.html">').test(html), between(html, /<head>.{0,120}/));
    check('<html> com data-easyhtml-capture="1" e classes preservadas', /<html[^>]*data-easyhtml-capture="1"/.test(html) && /<html[^>]*class="dark-mode"/.test(html));
    check('<body> com classe preservada', /<body[^>]*class="logged-in"/.test(html));
    check('CSS em <style data-easyhtml-css>', /<style data-easyhtml-css="">/.test(html));
    check('CSS-in-JS (insertRule) presente', html.includes('rgb(70, 80, 90)'));
    check('adoptedStyleSheets do documento', html.includes('rgb(100, 110, 120)'));
    check('CSS cross-origin embutido', html.includes('rgb(10, 20, 30)'));
    check('@import resolvido (com media)', /@media screen\s*\{[^}]*\.imported \{ color: rgb\(40, 50, 60\)/.test(html));
    check('url() de CSS cross-origin absoluto/inline', !html.includes('../img/b-bg.png') && (html.includes(srv.B + '/img/b-bg.png') || /\.xorigin[^}]*url\("data:image\/png/.test(html)));
    check('background usado virou data: URI', /\.local-css[^}]*url\("data:image\/png/.test(html));
    check('url() em atributo style → data:', /height: 1600px; background: url\(&quot;data:image\/png|height: 1600px; background: url\("data:image\/png/.test(html));
    const imgSrc = (id) => (html.match(new RegExp('<img[^>]*id="' + id + '"[^>]*>')) || [''])[0];
    check('<img> same-origin → data:', /src="data:image\/png;base64,/.test(imgSrc('img-a')) && !/srcset/.test(imgSrc('img-a')));
    check('<img> cross-origin → data:', /src="data:image\/png;base64,/.test(imgSrc('img-b')));
    check('<img> protegida por cookie (login) → data:', /src="data:image\/png;base64,/.test(imgSrc('img-private')), imgSrc('img-private').slice(0, 120));
    check('<img loading=lazy> → data:', /src="data:image\/png;base64,/.test(imgSrc('img-lazy')));
    check('input value', /<input id="name" name="name"[^>]* value="Maria Silva">/.test(html));
    check('password mascarado (sem vazar)', /<input id="pw" type="password"[^>]* value="•••••••">/.test(html) && !html.includes('segredo'));
    check('checkbox checked', /<input id="cb" type="checkbox"[^>]* checked="">/.test(html));
    check('select: option selecionada', /<option value="b" selected="">/.test(html) && !/<option value="a" selected/.test(html));
    check('textarea com texto', /<textarea id="ta"[^>]*>Texto digitado<\/textarea>/.test(html));
    check('canvas → <img> data:', /<img id="cv" width="60" height="30" data-easyhtml-from="canvas" src="data:image\/png/.test(html));
    check('shadow DOM → <template shadowrootmode="open">', /<my-card><template shadowrootmode="open">/.test(html) && html.includes('rgb(5, 6, 7)') && html.includes('font-weight: 700'));
    check('iframe same-origin → srcdoc', /<iframe id="same"[^>]*srcdoc="[^"]*Frame content/.test(html) && !/<iframe id="same"[^>]*\ssrc=/.test(html.replace(/srcdoc="[^"]*"/g, '')));
    check('iframe srcdoc com imagem inline e base', /srcdoc="[^"]*&lt;base href=&quot;http[^"]*data:image\/png/.test(html));
    check('iframe cross-origin → placeholder', /<div id="cross"[^>]*data-easyhtml-placeholder="iframe"[^>]*style="[^"]*width:304px;height:84px/.test(html));
    check('links absolutos', html.includes('href="' + srv.A + '/page2.html"'));
    check('<use href="#dot"> preservado', html.includes('<use href="#dot">'));
    check('nenhuma UI da extensão na captura', !/easyhtml-ui/.test(html));
    check('página real não foi alterada', await page.evaluate(() => !!document.querySelector('script') && !document.documentElement.hasAttribute('data-easyhtml-capture') && document.getElementById('name').value === 'Maria Silva' && !document.querySelector('easyhtml-ui')));
    check('rolagem restaurada', (await page.evaluate(() => window.scrollY)) === 0);

    // ───────── 2. Seleção de elementos ─────────
    console.log('\n[2] Seleção de elementos (picker)');
    await sw.evaluate((id) => self.easyhtml.startPicker(id), tabId);
    check('overlay do picker na página', await page.evaluate(() => !!document.querySelector('easyhtml-ui[data-easyhtml-ui]')));
    const center = async (sel) => {
      const b = await page.locator(sel).first().boundingBox();
      return [b.x + b.width / 2, b.y + b.height / 2];
    };
    let [x, y] = await center('#title');
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
    [x, y] = await center('.injected');
    await page.keyboard.down('Shift');
    await page.mouse.click(x, y);
    [x, y] = await center('my-card .pick-me');
    await page.mouse.click(x, y);
    [x, y] = await center('#inner');
    await page.mouse.click(x, y);
    await page.keyboard.up('Shift');
    await page.keyboard.press('ArrowUp'); // #inner → #wrap
    check('clique do picker não disparou ação da página', (await page.evaluate(() => location.href)) === srv.A + '/index.html');
    await page.keyboard.press('Enter');
    const sel = await waitFor(() => sw.evaluate(async () => { const l = await self.easyhtml.getLast(); return l && l.meta.kind === 'selection' ? l.json : null; }), 20000);
    check('captura de seleção concluída', !!sel);
    if (sel) {
      fs.writeFileSync(path.join(OUT, 'selection.easyhtml.json'), sel);
      const sb = JSON.parse(sel);
      const sh = sb.pages[0].html;
      check('kind selection / selection: true', sb.kind === 'selection' && sb.pages[0].selection === true);
      check('data-easyhtml-root="1" no h1', /<h1 class="xorigin" id="title" data-easyhtml-root="1">/.test(sh));
      check('data-easyhtml-root="2" no .injected', /<div class="injected box" data-easyhtml-root="2">/.test(sh));
      check('elemento em shadow DOM → marca no host (3)', /<my-card data-easyhtml-root="3">/.test(sh) && !/pick-me" data-easyhtml-root/.test(sh));
      check('↑ seleciona o pai (#wrap = 4)', /<div id="wrap" class="box" data-easyhtml-root="4">/.test(sh) && !/id="inner"[^>]*data-easyhtml-root/.test(sh));
      check('documento inteiro presente na seleção', sh.includes('rgb(70, 80, 90)') && sh.includes('img-private'));
      check('overlay fora da captura', !/easyhtml-ui|Capturar \d elemento/.test(sh));
      check('página real sem data-easyhtml-root', await page.evaluate(() => !document.querySelector('[data-easyhtml-root]')));
      await page.screenshot({ path: path.join(OUT, 'picker-result-bar.png') });
      check('barra de resultado (Copiar/Baixar) na página', await page.evaluate(() => !!document.querySelector('easyhtml-ui')));
    }
    await page.evaluate(() => document.querySelectorAll('easyhtml-ui').forEach((e) => e.remove()));

    // ───────── 3. Popup: copiar ─────────
    console.log('\n[3] Popup');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: srv.A });
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 360, height: 600 });
    await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`);
    await popup.click('#btn-page');
    await popup.waitForSelector('#result:not([hidden])');
    await waitFor(() => popup.evaluate(() => !document.querySelector('#btn-page').disabled), 20000);
    const sizeTxt = await popup.textContent('#result-size');
    check('popup mostra tamanho da captura', /\d+(\.\d)? (KB|MB|B)/.test(sizeTxt), sizeTxt);
    await popup.screenshot({ path: path.join(OUT, 'popup.png') });
    await popup.click('#btn-copy');
    await sleep(300);
    let clip = '';
    try { clip = await page.evaluate(() => navigator.clipboard.readText()); } catch (e) { clip = 'ERR ' + e.message; }
    check('popup: "Copiar para o Figma" copia o JSON', clip.startsWith('{"format":"easyhtml-capture"'), clip.slice(0, 80));
    const dlPromise = popup.waitForEvent('download', { timeout: 5000 }).catch(() => null);
    await popup.click('#btn-download');
    const dl = await dlPromise;
    const statusTxt = await popup.textContent('#status');
    check('popup: "Baixar" inicia download', !!dl || /Download iniciado/.test(statusTxt), statusTxt);
    await popup.check('#opt-scroll');
    const stored = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
    check('opção de rolagem persistida', stored && stored.autoScroll === true);
    await popup.close();

    // ───────── 4. Fluxo ─────────
    console.log('\n[4] Gravação de fluxo');
    await page.bringToFront();
    const startRes = await sw.evaluate((id) => self.easyhtml.flowStart(id), tabId);
    check('fluxo iniciado com 1 tela', startRes.count === 1, JSON.stringify(startRes));
    check('barra "Gravando fluxo" na página', await page.evaluate(() => !!document.querySelector('easyhtml-ui')));
    await page.goto(srv.A + '/page2.html');
    const c2 = await waitFor(() => sw.evaluate(async () => (await self.easyhtml.flowExport() || {}).count >= 2 ? 2 : 0), 10000, 300);
    check('captura automática ao navegar (load)', c2 === 2);
    await page.evaluate(() => window.go(1)); // pushState (SPA)
    const c3 = await waitFor(() => sw.evaluate(async () => ((await self.easyhtml.flowExport()) || {}).count >= 3), 10000, 300);
    check('captura automática em pushState (SPA)', !!c3);
    await page.screenshot({ path: path.join(OUT, 'flow-toolbar.png') });
    const dup = await sw.evaluate(async (id) => {
      await new Promise((r) => setTimeout(r, 1200));
      const a = await self.easyhtml.flowCapture(id, false);
      return a;
    }, tabId);
    check('de-dup de tela idêntica', dup.skipped === 'duplicate' && dup.count === 3, JSON.stringify(dup));
    const stop = await sw.evaluate(() => self.easyhtml.flowStop(true));
    const fb = JSON.parse(stop.json);
    fs.writeFileSync(path.join(OUT, 'flow.easyhtml.json'), stop.json);
    check('fluxo exportado: kind flow, 3 telas, ids c1..c3', fb.kind === 'flow' && fb.pages.length === 3 && fb.pages.map((x) => x.id).join() === 'c1,c2,c3');
    check('telas do fluxo na ordem', fb.pages[0].url.endsWith('/index.html') && fb.pages[1].url.endsWith('/page2.html') && fb.pages[2].url.endsWith('/step-1') && fb.pages[2].html.includes('Passo 1'));
    await sw.evaluate(() => self.easyhtml.flowDiscard());

    // ───────── 5. Atalho (Alt+Shift+F) ─────────
    console.log('\n[5] Atalho de teclado');
    await page.goto(srv.A + '/index.html');
    const dl2 = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
    await sw.evaluate((id) => self.easyhtml.captureForCommand(id), tabId);
    const d2 = await dl2;
    check('atalho baixa .easyhtml.json', !!d2 && /\.easyhtml\.json$/.test(d2.suggestedFilename()), d2 && d2.suggestedFilename());
    check('atalho mostra barra Copiar/Baixar', await page.evaluate(() => !!document.querySelector('easyhtml-ui')));

    // ───────── 6. Página restrita ─────────
    const errTab = await sw.evaluate(async () => { const t = await chrome.tabs.create({ url: 'chrome://version', active: false }); await new Promise((r) => setTimeout(r, 800)); return t.id; });
    const err = await sw.evaluate(async (id) => { try { await self.easyhtml.captureFull(id); return 'sem erro'; } catch (e) { return String(e.message); } }, errTab);
    check('chrome:// falha com erro (sem travar)', err !== 'sem erro', err);
    await sw.evaluate((id) => chrome.tabs.remove(id), errTab);

    // ───────── 7. Renderização autocontida (servidores DESLIGADOS) ─────────
    console.log('\n[7] Renderização do HTML capturado com os servidores desligados');
    await srv.close();
    const view = await context.newPage();
    await view.setViewportSize({ width: 1280, height: 800 });
    await view.setContent('<!doctype html><html><body style="margin:0"></body></html>');
    await view.evaluate((h) => new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'border:0;width:1280px;height:800px;display:block';
      f.onload = () => setTimeout(resolve, 500);
      f.srcdoc = h;
      document.body.appendChild(f);
    }), html);
    const frame = view.frames()[1];
    const r = await frame.evaluate(() => {
      const col = (s) => getComputedStyle(document.querySelector(s)).color;
      const ok = (id) => { const i = document.getElementById(id); return i && i.complete && i.naturalWidth > 0; };
      const card = document.querySelector('my-card');
      return {
        injected: col('.injected'), adopted: col('.adopted'), xorigin: col('.xorigin'), imported: col('.imported'),
        imgs: ['img-a', 'img-b', 'img-private', 'img-lazy', 'cv'].map((id) => ok(id)),
        shadow: card && card.shadowRoot && card.shadowRoot.querySelector('.in') ? getComputedStyle(card.shadowRoot.querySelector('.in')).color : null,
        sameFrame: (() => { try { return document.getElementById('same').contentDocument.getElementById('fp').textContent; } catch (e) { return 'ERR'; } })(),
        bg: getComputedStyle(document.querySelector('.local-css')).backgroundImage.slice(0, 30),
      };
    });
    check('render: cores do CSS', r.injected === 'rgb(70, 80, 90)' && r.adopted === 'rgb(100, 110, 120)' && r.xorigin === 'rgb(10, 20, 30)' && r.imported === 'rgb(40, 50, 60)', JSON.stringify(r));
    check('render: imagens carregam sem servidor (data:)', r.imgs.every(Boolean), JSON.stringify(r.imgs));
    check('render: Declarative Shadow DOM anexado', r.shadow === 'rgb(5, 6, 7)', r.shadow);
    check('render: iframe srcdoc', r.sameFrame === 'Frame content', r.sameFrame);
    check('render: background inline', r.bg.startsWith('url("data:image/png'), r.bg);
    await view.screenshot({ path: path.join(OUT, 'render.png') });
    await view.close();
  } finally {
    await context.close().catch(() => {});
    await srv.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} verificações passaram. Saída em ${OUT}`);
  if (failed.length) { console.log('Falharam:\n - ' + failed.map((f) => f.name).join('\n - ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
