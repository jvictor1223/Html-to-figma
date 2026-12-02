#!/usr/bin/env node
/*
 * End-to-end check of "easyhtml-capture" bundle import in ui.html.
 *
 *   node "Import HTML/test/capture-import.test.js" [artifactDir]
 *
 * Loads ui.html in headless Chromium (Playwright), stubs parent.postMessage
 * (the plugin iframe talks to code.js through it), feeds capture bundles by
 * paste / file input, clicks "Iniciar" and asserts on the IR that would be
 * sent to code.js. Exit code 1 on any failure.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const UI = 'file://' + path.resolve(__dirname, '..', 'ui.html');
const OUT = process.argv[2] || path.join(require('os').tmpdir(), 'easyhtml-plugin-test');
fs.mkdirSync(OUT, { recursive: true });

// 4×4 red PNG (canvas.toDataURL).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHklEQVR4AYTIsQkAAADCsOL/P+sqLha6RAb3YvoQAAAA///DVnJmAAAABklEQVQDANvLCAFlE5bJAAAAAElFTkSuQmCC';

function doc(body, { title = 'Página', url = 'https://app.exemplo.com/', head = '' } = {}) {
  return `<!DOCTYPE html><html data-easyhtml-capture="1"><head><base href="${url}"><title>${title}</title>`
    + `<style data-easyhtml-css>${head}</style></head><body>${body}</body></html>`;
}
function bundle(kind, pages) {
  return {
    format: 'easyhtml-capture', version: 1, createdAt: new Date().toISOString(),
    source: 'extension', kind,
    pages: pages.map((p, i) => Object.assign({
      id: 'c' + (i + 1), capturedAt: new Date().toISOString(), devicePixelRatio: 2,
      scroll: { x: 0, y: 0 }, colorScheme: 'light', selection: kind === 'selection',
    }, p)),
  };
}

const CASES = [];
const check = (cond, msg) => { if (!cond) throw new Error(msg); };

// 1. Whole page
CASES.push({
  name: 'page', via: 'paste',
  bundle: bundle('page', [{
    url: 'https://app.exemplo.com/dashboard', title: 'Dashboard — Exemplo',
    viewport: { width: 1280, height: 800 },
    html: doc('<header style="height:80px;background:#123">Topo</header><main style="padding:24px;height:2000px"><h1>Olá</h1></main>',
      { title: 'Dashboard — Exemplo', head: 'body{background:#fafafa}' }),
  }]),
  assert(roots) {
    check(roots.length === 1, 'expected 1 root, got ' + roots.length);
    check(roots[0].name === 'Dashboard — Exemplo', 'name: ' + roots[0].name);
    check(Math.round(roots[0].width) === 1280, 'width: ' + roots[0].width);
    check(roots[0].height >= 2000, "height (tall page, no scrollbar gutter): " + roots[0].height);
    check(texts(roots[0]).includes('Olá'), 'missing text');
  },
});

// 2. Selection with 2 picked roots (picked in reverse DOM order)
CASES.push({
  name: 'selection', via: 'paste',
  bundle: bundle('selection', [{
    url: 'https://loja.exemplo.com/p/1', title: 'Produto',
    viewport: { width: 1200, height: 900 },
    html: doc(
      '<div style="padding:40px">'
      + '<section class="hero" data-easyhtml-root="2" style="width:600px;height:200px;background:#eee"><h2>Hero</h2></section>'
      + '<div style="height:100px"></div>'
      + '<aside aria-label="Carrinho" data-easyhtml-root="1" style="margin-left:300px;width:320px;padding:10px;background:#ddf"><p>Itens</p></aside>'
      + '</div>', { title: 'Produto' }),
  }]),
  assert(roots) {
    check(roots.length === 2, 'expected 2 roots, got ' + roots.length);
    check(roots[0].name === 'Produto — Carrinho', 'name0: ' + roots[0].name);
    check(roots[1].name === 'Produto — section.hero', 'name1: ' + roots[1].name);
    check(Math.round(roots[0].width) === 340 && Math.round(roots[1].width) === 600, 'widths');
    // Children are positioned relative to their root.
    const p = roots[0].children.find(c => c.type === 'rich_text' || c.type === 'frame');
    check(p && p.x >= 0 && p.x < 40 && p.y >= 0 && p.y < 40, 'child offset not root-relative: ' + JSON.stringify(p && { x: p.x, y: p.y }));
  },
});

// 3. Flow with 2 pages of different widths
CASES.push({
  name: 'flow', via: 'file',
  bundle: bundle('flow', [
    { url: 'https://app.exemplo.com/login', title: 'Login', viewport: { width: 1024, height: 700 },
      html: doc('<form><input value="joao"></form>', { title: 'Login' }) },
    { url: 'https://app.exemplo.com/home', title: '', viewport: { width: 390, height: 844 },
      html: doc('<p>Home mobile</p>', { title: '' }) },
  ]),
  assert(roots) {
    check(roots.length === 2, 'expected 2 roots, got ' + roots.length);
    check(roots[0].name === '1. Login', 'name0: ' + roots[0].name);
    check(roots[1].name === '2. app.exemplo.com', 'name1: ' + roots[1].name);
    check(Math.round(roots[0].width) === 1024 && Math.round(roots[1].width) === 390, 'widths: ' + roots.map(r => r.width));
  },
});

// 4. Declarative shadow DOM + data: URI image + iframe placeholder
CASES.push({
  name: 'shadow+image', via: 'paste',
  bundle: bundle('page', [{
    url: 'https://app.exemplo.com/x', title: 'Shadow', viewport: { width: 800, height: 600 },
    html: doc(
      '<my-card><template shadowrootmode="open"><style>.c{padding:12px;background:#eef;border:1px solid #99a}</style>'
      + '<div class="c"><p>Sombra interna</p><slot></slot></div></template><span>Texto projetado</span></my-card>'
      + `<img src="${PNG}" style="width:40px;height:40px">`
      + '<div data-easyhtml-placeholder="iframe" style="width:300px;height:150px"></div>',
      { title: 'Shadow' }),
  }]),
  assert(roots, images) {
    check(roots.length === 1, 'expected 1 root');
    const t = texts(roots[0]);
    check(t.includes('Sombra interna'), 'shadow content missing: ' + JSON.stringify(t));
    check(t.includes('Texto projetado'), 'slotted content missing: ' + JSON.stringify(t));
    const img = find(roots[0], n => n.type === 'img');
    check(img && img._imageRef, 'img without _imageRef');
    check(images[img._imageRef] > 0, 'no image bytes for ' + img._imageRef);
    const ph = find(roots[0], n => n.name === 'iframe (não capturado)');
    check(ph && Math.round(ph.width) === 300 && ph.styles.background, 'iframe placeholder missing');
  },
});

// 5. Large bundle (~15 MB) must not be dumped into the textarea
CASES.push({
  name: 'large', via: 'paste',
  bundle: bundle('page', [{
    url: 'https://big.exemplo.com/', title: 'Grande', viewport: { width: 1000, height: 700 },
    html: doc('<!--' + 'x'.repeat(15 * 1024 * 1024) + '--><p>fim</p>', { title: 'Grande' }),
  }]),
  assert(roots, images, state) {
    check(roots.length === 1, 'expected 1 root');
    check(state.textareaLen === 0, 'bundle was dumped into textarea (' + state.textareaLen + ' chars)');
    check(/Captura da extensão/.test(state.info), 'summary missing: ' + state.info);
  },
});

function texts(n, out = []) {
  if (!n) return out;
  if (n.fullText) out.push(n.fullText.trim());
  (n.children || []).forEach(c => texts(c, out));
  return out;
}
function find(n, pred) {
  if (!n) return null;
  if (pred(n)) return n;
  for (const c of n.children || []) { const r = find(c, pred); if (r) return r; }
  return null;
}

async function openUi(browser) {
  const page = await browser.newPage({ viewport: { width: 420, height: 720 }, deviceScaleFactor: 1 });
  page.on('pageerror', e => console.error('  [pageerror]', e.message));
  await page.addInitScript(() => {
    window.__msgs = [];
    const orig = window.postMessage.bind(window);
    window.postMessage = function (m, t) {
      if (m && m.pluginMessage) {
        const pm = m.pluginMessage;
        if (pm.type === 'import-images') {
          const sizes = {};
          for (const k in pm.images) sizes[k] = pm.images[k] ? pm.images[k].length : 0;
          window.__msgs.push({ type: 'import-images', sizes });
        } else window.__msgs.push(pm);
        return;
      }
      return orig(m, t);
    };
  });
  await page.goto(UI);
  return page;
}

async function waitReady(page) {
  await page.waitForFunction(() => /prontos|Nenhum|Erro/.test(document.getElementById('progress-label').textContent), null, { timeout: 90000 });
  const label = await page.textContent('#progress-label');
  if (!/prontos/.test(label)) throw new Error('parse failed: ' + label);
}

async function importAndCollect(page) {
  await page.click('#import-btn');
  await page.waitForFunction(() => window.__msgs.some(m => m.type === 'import-end'));
  return page.evaluate(() => {
    const chunks = window.__msgs.filter(m => m.type === 'import-root').sort((a, b) => a.index - b.index).map(m => m.chunk);
    const images = {};
    window.__msgs.filter(m => m.type === 'import-images').forEach(m => Object.assign(images, m.sizes));
    return {
      roots: JSON.parse(chunks.join('')), images,
      state: {
        textareaLen: document.getElementById('html-input').value.length,
        info: document.getElementById('capture-info-text').textContent,
      },
    };
  });
}

(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  for (const tc of CASES) {
    const page = await openUi(browser);
    const json = JSON.stringify(tc.bundle);
    const t0 = Date.now();
    try {
      if (tc.via === 'paste') {
        // Ctrl/Cmd+V outside the textarea (document-level paste).
        await page.evaluate((text) => {
          const dt = new DataTransfer();
          dt.setData('text/plain', text);
          document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }, json);
      } else {
        const f = path.join(OUT, tc.name + '.easyhtml.json');
        fs.writeFileSync(f, json);
        await page.setInputFiles('#file-input', f);
      }
      await waitReady(page);
      await page.screenshot({ path: path.join(OUT, tc.name + '.png') });
      const { roots, images, state } = await importAndCollect(page);
      fs.writeFileSync(path.join(OUT, tc.name + '.ir.json'), JSON.stringify(roots, null, 1).slice(0, 2e6));
      tc.assert(roots, images, state);
      console.log(`PASS ${tc.name} (${roots.length} frame(s): ${roots.map(r => `${r.name} ${Math.round(r.width)}x${Math.round(r.height)}`).join(' | ')}) ${Date.now() - t0}ms`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${tc.name}: ${e.message}`);
    }
    await page.close();
  }

  // Regression: plain HTML in the textarea still parses with the Options viewport.
  {
    const page = await openUi(browser);
    try {
      await page.click('#card-paste');
      await page.evaluate(() => {
        const ta = document.getElementById('html-input');
        ta.value = '<!DOCTYPE html><html><head><title>Plain</title></head><body><div class="slide" style="width:500px;height:300px;background:#f00"><h1>A</h1></div><div class="slide" style="width:500px;height:300px"><h1>B</h1></div></body></html>';
        const dt = new DataTransfer();
        dt.setData('text/plain', ta.value);
        ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await waitReady(page);
      const { roots, state } = await importAndCollect(page);
      check(roots.length === 2, 'expected 2 .slide roots, got ' + roots.length);
      check(roots.every(r => Math.round(r.width) === 500 && r.viewport === 'desktop'), 'plain roots: ' + roots.map(r => r.width + '/' + r.viewport));
      check(state.textareaLen > 0, 'textarea was cleared');
      console.log('PASS regression-plain-html');
    } catch (e) {
      failed++;
      console.log('FAIL regression-plain-html: ' + e.message);
    }
    await page.close();
  }

  await browser.close();
  console.log(failed ? `${failed} failure(s)` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
