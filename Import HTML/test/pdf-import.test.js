#!/usr/bin/env node
/*
 * End-to-end check of PDF import in ui.html (SECTION 24).
 *
 *   node "Import HTML/test/pdf-import.test.js" [artifactDir]
 *
 * Builds a 2-page PDF fixture with Chromium's page.pdf(), loads ui.html in
 * headless Chromium (Playwright), stubs parent.postMessage like
 * capture-import.test.js, feeds the PDF through the file input and asserts on
 * the IR that would be sent to code.js: one frame per page ("Página N"), the
 * text as editable text nodes, and a background image without the text.
 *
 * pdf.js is requested from the pinned cdnjs URL. When the network cannot reach
 * cdnjs, point PDFJS_DIR at a local pdfjs-dist@3.11.174 package (the folder
 * with build/pdf.min.js) and those requests are answered from disk.
 * Exit code 1 on any failure.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const UI = 'file://' + path.resolve(__dirname, '..', 'ui.html');
const OUT = process.argv[2] || path.join(require('os').tmpdir(), 'easyhtml-pdf-test');
fs.mkdirSync(OUT, { recursive: true });

const check = (cond, msg) => { if (!cond) throw new Error(msg); };

function localPdfjsDir() {
  if (process.env.PDFJS_DIR) return process.env.PDFJS_DIR;
  try { return path.dirname(require.resolve('pdfjs-dist/package.json')); } catch (e) { return null; }
}

const FIXTURE_HTML = `<!DOCTYPE html><html><head><style>
  @page { size: 600px 800px; margin: 0 }
  body { margin: 0; font-family: Arial, Helvetica, sans-serif }
  .pg { width: 600px; height: 800px; position: relative; page-break-after: always; overflow: hidden }
  h1 { position: absolute; left: 40px; top: 40px; margin: 0; font-size: 36px; color: #c0392b; font-weight: 700 }
  p  { position: absolute; left: 40px; top: 110px; width: 500px; margin: 0; font-size: 16px; color: #222 }
  .box { position: absolute; left: 40px; top: 300px; width: 200px; height: 120px; background: #2e86de }
</style></head><body>
  <div class="pg"><h1>Relatório Trimestral</h1><p>Receita cresceu doze por cento no período.</p><div class="box"></div></div>
  <div class="pg"><h1>Segunda página</h1><p>Somente texto nesta página.</p></div>
</body></html>`;

async function makeFixture(browser) {
  const page = await browser.newPage();
  await page.setContent(FIXTURE_HTML);
  const file = path.join(OUT, 'fixture.pdf');
  fs.writeFileSync(file, await page.pdf({ width: '600px', height: '800px', printBackground: true, preferCSSPageSize: true }));
  await page.close();
  return file;
}

function texts(n, out = []) {
  if (!n) return out;
  if (n.fullText) out.push(n.fullText.trim());
  (n.children || []).forEach(c => texts(c, out));
  return out;
}
function findAll(n, pred, out = []) {
  if (!n) return out;
  if (pred(n)) out.push(n);
  (n.children || []).forEach(c => findAll(c, pred, out));
  return out;
}

async function openUi(browser, pdfjsDir) {
  const page = await browser.newPage({ viewport: { width: 420, height: 720 }, deviceScaleFactor: 1 });
  page.on('pageerror', e => console.error('  [pageerror]', e.message));
  if (pdfjsDir) {
    await page.route('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/**', (route) => {
      const name = route.request().url().split('/').pop();
      const f = path.join(pdfjsDir, 'build', name);
      if (!fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
      route.fulfill({
        status: 200, body: fs.readFileSync(f),
        headers: { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' },
      });
    });
  }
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
        // Bulk imports wait for code.js's 'done' before the next file.
        if (pm.type === 'import-end' && window.__autoDone) {
          setTimeout(() => window.onmessage({ data: { pluginMessage: { type: 'done', count: 1 } } }), 0);
        }
        return;
      }
      return orig(m, t);
    };
  });
  await page.goto(UI);
  return page;
}

async function waitReady(page) {
  await page.waitForFunction(() => /prontos|Nenhum|Erro|PDF:|Não foi possível/.test(document.getElementById('progress-label').textContent), null, { timeout: 120000 });
  const label = await page.textContent('#progress-label');
  if (!/prontos/.test(label)) throw new Error('parse failed: ' + label);
}

async function importAndCollect(page) {
  await page.click('#import-btn');
  await page.waitForFunction(() => window.__msgs.some(m => m.type === 'import-end'), null, { timeout: 60000 });
  return page.evaluate(() => {
    const chunks = window.__msgs.filter(m => m.type === 'import-root').sort((a, b) => a.index - b.index).map(m => m.chunk);
    const images = {};
    window.__msgs.filter(m => m.type === 'import-images').forEach(m => Object.assign(images, m.sizes));
    return { roots: JSON.parse(chunks.join('')), images, info: document.getElementById('capture-info-text').textContent };
  });
}

(async () => {
  const browser = await chromium.launch();
  const fixture = await makeFixture(browser);
  const pdfjsDir = localPdfjsDir();
  if (pdfjsDir) console.log('pdf.js served from ' + pdfjsDir);
  let failed = 0;
  const run = async (name, fn) => {
    const page = await openUi(browser, pdfjsDir);
    const t0 = Date.now();
    try { await fn(page); console.log(`PASS ${name} ${Date.now() - t0}ms`); }
    catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
    await page.close();
  };

  // 1. File input → one frame per page, editable text, background image.
  await run('pdf-file-input', async (page) => {
    await page.setInputFiles('#file-input', fixture);
    await waitReady(page);
    await page.screenshot({ path: path.join(OUT, 'pdf.png') });
    const { roots, images, info } = await importAndCollect(page);
    fs.writeFileSync(path.join(OUT, 'pdf.ir.json'), JSON.stringify(roots, null, 1).slice(0, 2e6));
    check(roots.length === 2, 'expected 2 roots, got ' + roots.length);
    check(roots[0].name === 'Página 1' && roots[1].name === 'Página 2', 'names: ' + roots.map(r => r.name));
    roots.forEach(r => check(Math.round(r.width) === 450 && Math.round(r.height) === 600,
      'page size (600×800 CSS px = 450×600 pt): ' + r.width + '×' + r.height));
    const t1 = texts(roots[0]).join(' | '), t2 = texts(roots[1]).join(' | ');
    check(/Relatório Trimestral/.test(t1), 'heading missing on page 1: ' + t1);
    check(/Receita cresceu doze por cento/.test(t1), 'paragraph missing on page 1: ' + t1);
    check(/Segunda página/.test(t2), 'heading missing on page 2: ' + t2);
    const heading = findAll(roots[0], n => n.fullText && /Relatório/.test(n.fullText))[0];
    const st = heading.styles || (heading.ranges && heading.ranges[0]) || {};
    const json = JSON.stringify(heading);
    check(/"fontWeight":(6|7|8|9)00/.test(json), 'heading not bold: ' + json.slice(0, 400));
    const c = (json.match(/"color":\{"r":([\d.]+),"g":([\d.]+),"b":([\d.]+)/) || []).slice(1).map(Number);
    check(c.length === 3 && c[0] > 0.6 && c[1] < 0.35 && c[2] < 0.3, 'heading color not red: ' + c);
    check(Math.abs(heading.x - 30) < 6 && Math.abs(heading.y - 30) < 8, `heading position ${heading.x},${heading.y} (expected ~30,30)`);
    const imgs1 = findAll(roots[0], n => n.type === 'img');
    check(imgs1.length === 1 && images[imgs1[0]._imageRef] > 0, 'page 1 background image missing');
    check(findAll(roots[1], n => n.type === 'img').length === 0, 'text-only page 2 should have no image');
    check(/PDF: fixture\.pdf — 2 páginas/.test(info), 'summary: ' + info);
    void st;
  });

  // 2. The background bitmap has the box but not the text (no doubled text).
  await run('pdf-bitmap-without-text', async (page) => {
    const b64 = fs.readFileSync(fixture).toString('base64');
    const r = await page.evaluate(async (b64) => {
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bundle = await pdfFileToCaptureBundle(new File([u8], 'x.pdf', { type: 'application/pdf' }));
      const src = (bundle.pages[0].html.match(/src="(data:image\/[^"]+)"/) || [])[1];
      const img = new Image(); img.src = src; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
      const k = img.width / 450;
      const dark = (x, y, w, h) => {
        const d = ctx.getImageData(x * k, y * k, w * k, h * k).data; let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) n++;
        return n;
      };
      return { w: img.width, heading: dark(25, 25, 300, 40), box: dark(35, 230, 140, 80) };
    }, b64);
    check(r.w === 900, 'bitmap should be rendered at 2× (900 px): ' + r.w);
    check(r.heading === 0, 'text was painted into the background bitmap (' + r.heading + ' px)');
    check(r.box > 1000, 'colored box missing from the bitmap');
  });

  // 3. Errors in Portuguese for a broken PDF.
  await run('pdf-invalid', async (page) => {
    const f = path.join(OUT, 'broken.pdf');
    fs.writeFileSync(f, '%PDF-1.4\nisto não é um pdf de verdade');
    await page.setInputFiles('#file-input', f);
    await page.waitForFunction(() => /PDF:/.test(document.getElementById('progress-label').textContent), null, { timeout: 60000 });
    const label = await page.textContent('#progress-label');
    check(/não é um PDF válido|corrompido/.test(label), 'error label: ' + label);
  });

  // 4. Several files at once (bulk list): the PDF keeps one frame per page.
  await run('pdf-bulk', async (page) => {
    const html = path.join(OUT, 'outro.html');
    fs.writeFileSync(html, '<!DOCTYPE html><html><head><title>Outro</title></head><body><h1>Arquivo HTML</h1></body></html>');
    await page.evaluate(() => { window.__autoDone = true; });
    await page.setInputFiles('#file-input', [fixture, html]);
    await page.waitForFunction(() => !document.getElementById('success-modal').hidden, null, { timeout: 120000 });
    const jobs = await page.evaluate(() => {
      const out = []; let cur = null;
      for (const m of window.__msgs) {
        if (m.type === 'import-options') cur = { section: m.options.sectionName, chunks: [] };
        if (m.type === 'import-root' && cur) cur.chunks.push(m.chunk);
        if (m.type === 'import-end' && cur) { out.push({ section: cur.section, roots: JSON.parse(cur.chunks.join('')).map(r => r.name) }); cur = null; }
      }
      return { out, modal: document.getElementById('modal-sub').textContent };
    });
    check(jobs.out.length === 2, 'expected 2 imports: ' + JSON.stringify(jobs));
    check(jobs.out[0].section === 'fixture.pdf' && jobs.out[0].roots.join() === 'Página 1,Página 2', 'pdf job: ' + JSON.stringify(jobs.out[0]));
    check(jobs.out[1].roots.length >= 1, 'html job: ' + JSON.stringify(jobs.out[1]));
    check(/2 páginas importadas/.test(jobs.modal), 'modal: ' + jobs.modal);
  });

  await browser.close();
  console.log(failed ? `${failed} failure(s)` : 'all passed');
  process.exit(failed ? 1 : 0);
})();
