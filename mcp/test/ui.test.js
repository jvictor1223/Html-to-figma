#!/usr/bin/env node
/*
 * End-to-end: coding agent → MCP server → plugin UI (ui.html in headless
 * Chromium) → import messages to code.js.
 *
 *   node mcp/test/ui.test.js
 *
 * The Figma side is stubbed like Import HTML/test/capture-import.test.js:
 * parent.postMessage is captured, and an 'import-end' is answered with the
 * 'done' message code.js would send.
 */
'use strict';
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');
const { McpClient, freePort, check } = require('./helpers');

const UI_URL = require('url').pathToFileURL(path.resolve(__dirname, '..', '..', 'Import HTML', 'ui.html')).href;

async function main() {
  const port = await freePort();
  const sitePort = await freePort();
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('<!doctype html><html><head><title>Preços</title><style>body{margin:0;font-family:sans-serif}'
      + '.plan{width:300px;height:200px;background:#eef}</style></head><body><h1>Planos</h1><div class="plan">Pro</div></body></html>');
  });
  await new Promise(r => site.listen(sitePort, '127.0.0.1', r));

  const mcp = new McpClient(port);
  await mcp.handshake();
  await mcp.waitForStderr(/listening on/);

  const browser = await chromium.launch();
  const failures = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t0} ms)`); }
    catch (e) { failures.push(name); console.error(`  ✗ ${name}\n    ${e.stack || e.message}`); }
  };

  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 720 } });
    page.on('pageerror', e => console.error('  [pageerror]', e.message));
    await page.addInitScript((mcpUrl) => {
      window.__EASYHTML_MCP_URL__ = mcpUrl;
      window.__msgs = [];
      const orig = window.postMessage.bind(window);
      window.postMessage = function (m, t) {
        if (m && m.pluginMessage) {
          const pm = m.pluginMessage;
          window.__msgs.push(pm.type === 'import-images' ? { type: 'import-images' } : pm);
          if (pm.type === 'import-end') {
            // What code.js answers after building the nodes.
            const chunks = window.__msgs.filter(x => x.type === 'import-root');
            const last = chunks.slice(-chunks[chunks.length - 1].total);
            const roots = JSON.parse(last.sort((a, b) => a.index - b.index).map(x => x.chunk).join(''));
            setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: { pluginMessage: {
              type: 'done', count: roots.length, nodeId: '9:9', summary: { variables: 2, textStyles: 1 },
            } } })), 30);
          }
          return;
        }
        return orig(m, t);
      };
    }, `http://127.0.0.1:${port}`);
    await page.goto(UI_URL);

    const lastRoots = () => page.evaluate(() => {
      const ends = window.__msgs.map((m, i) => m.type === 'import-start' ? i : -1).filter(i => i >= 0);
      const from = ends[ends.length - 1];
      const chunks = window.__msgs.slice(from).filter(m => m.type === 'import-root').sort((a, b) => a.index - b.index);
      return JSON.parse(chunks.map(c => c.chunk).join(''));
    });

    await step('saved setting turns the bridge on and the plugin connects', async () => {
      await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { pluginMessage: {
        type: 'settings', settings: { mcpAgents: true, sites: {} },
      } } })));
      await page.waitForFunction(() => document.getElementById('mcp-status-text').textContent === 'Agente conectado', null, { timeout: 10000 });
      check(await page.isVisible('#mcp-status'), 'status line visible');
      check(await page.evaluate(() => document.getElementById('tog-mcp').classList.contains('on')), 'toggle on');
      const st = await mcp.callTool('get_status');
      check(/Figma plugin: connected/.test(st.text), st.text);
    });

    await step('import_html: parsed with job viewports/theme, imported, result returned', async () => {
      const out = await mcp.callTool('import_html', {
        html: '<!doctype html><html><head><title>Página</title></head><body style="margin:0"><main class="wrap"><h1>Olá agente</h1><p>Texto</p></main></body></html>',
        css: '.wrap{padding:24px;background:#fafafa} h1{color:#7c3aed}',
        name: 'Agente', viewports: ['desktop', 'mobile'], theme: 'light',
      });
      check(!out.isError, out.text);
      check(/Imported into Figma: 2 frame\(s\)/.test(out.text), out.text);
      check(out.text.includes('2 color variable(s)') && out.text.includes('9:9'), out.text);
      const roots = await lastRoots();
      check(roots.length === 2, 'roots: ' + roots.length);
      check(roots.every(r => /^Agente — /.test(r.name)), 'names: ' + roots.map(r => r.name));
      check(out.text.includes(`"${roots[1].name}"`), 'frame names in result');
      const widths = roots.map(r => Math.round(r.width)).sort((a, b) => a - b);
      check(widths[0] === 375 && widths[1] === 1440, 'widths: ' + widths);
      check(roots.every(r => r.theme === 'light'), 'theme pass');
      const state = await page.evaluate(() => ({
        vps: Array.from(SELECTED_VPS), theme: OPT_THEME,
        css: document.getElementById('css-input').value,
        html: document.getElementById('html-input').value,
        saved: window.__msgs.filter(m => m.type === 'save-settings').length,
      }));
      check(JSON.stringify(state.vps) === '["desktop"]' && state.theme === 'auto', 'job options leaked: ' + JSON.stringify(state));
      check(state.css.includes('#7c3aed') && state.html.includes('Olá agente'), 'html/css fields');
      check(state.saved === 0, 'a job must not save settings');
      const types = await page.evaluate(() => window.__msgs.map(m => m.type));
      ['import-start', 'import-options', 'import-root', 'import-end'].forEach(t => check(types.includes(t), 'missing ' + t));
    });

    await step('import_url: page fetched by the plugin and imported', async () => {
      const out = await mcp.callTool('import_url', { url: `http://127.0.0.1:${sitePort}/precos`, viewports: ['tablet'] });
      check(!out.isError && /1 frame\(s\)/.test(out.text), out.text);
      const roots = await lastRoots();
      check(roots.length === 1 && Math.round(roots[0].width) === 768, 'tablet frame: ' + roots.map(r => r.width));
      check(roots[0].sourceUrl === `http://127.0.0.1:${sitePort}/precos`, 'sourceUrl: ' + roots[0].sourceUrl);
    });

    await step('import errors are reported back to the agent', async () => {
      const out = await mcp.callTool('import_url', { url: `http://127.0.0.1:${await freePort()}/nada` });
      check(out.isError && /Figma import failed/.test(out.text), out.text);
    });

    await step('toggle off: saved, status hidden, polling stops', async () => {
      await page.click('#settings-btn');
      await page.click('#tog-mcp');
      const saved = await page.evaluate(() => window.__msgs.filter(m => m.type === 'save-settings').pop());
      check(saved && saved.settings.mcpAgents === false, 'save-settings mcpAgents=false');
      check(!(await page.isVisible('#mcp-status')), 'status hidden');
      await new Promise(r => setTimeout(r, 5500));
      const st = await mcp.callTool('get_status');
      check(/not connected/.test(st.text), st.text);
      await page.click('#tog-mcp');
      await page.waitForFunction(() => document.getElementById('mcp-status-text').textContent === 'Agente conectado', null, { timeout: 10000 });
      const on = await page.evaluate(() => window.__msgs.filter(m => m.type === 'save-settings').pop());
      check(on.settings.mcpAgents === true, 'save-settings mcpAgents=true');
    });

    await step('server down: status says "Aguardando servidor MCP"', async () => {
      mcp.close();
      await page.waitForFunction(() => document.getElementById('mcp-status-text').textContent === 'Aguardando servidor MCP', null, { timeout: 10000 });
    });
  } finally {
    await browser.close();
    mcp.close();
    site.close();
  }
  console.log(failures.length ? `\n${failures.length} step(s) failed` : '\nall UI steps passed');
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
