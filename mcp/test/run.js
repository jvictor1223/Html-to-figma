#!/usr/bin/env node
/*
 * Protocol + bridge tests for mcp/server.js (no browser needed).
 *
 *   node mcp/test/run.js
 *
 * Spawns the server, does the MCP handshake over stdio and plays the Figma
 * plugin with plain HTTP requests (GET /jobs/next, POST /jobs/:id/result).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { McpClient, httpJson, freePort, check } = require('./helpers');

const H = { 'X-EasyHTML-Client': 'test-plugin' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Polls like the plugin until a job arrives, then answers with handler(job). */
async function fakePlugin(port, client, handler, { timeoutMs = 10000 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await httpJson(port, 'GET', `/jobs/next?client=${client}`, undefined, H);
    if (r.status === 200) {
      const job = r.json;
      const result = await handler(job);
      if (result) {
        const p = await httpJson(port, 'POST', `/jobs/${job.id}/result`, result, H);
        check(p.status === 200, 'result POST status ' + p.status);
      }
      return job;
    }
    check(r.status === 204, 'unexpected /jobs/next status ' + r.status);
    await sleep(100);
  }
  throw new Error('fake plugin: no job received');
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let port, mcp;

test('handshake, ping, tools/list, unknown method', async () => {
  const init = await mcp.handshake();
  check(init.result.protocolVersion === '2025-06-18', 'protocolVersion not echoed: ' + init.result.protocolVersion);
  check(init.result.serverInfo.name === 'easyhtml-mcp', 'serverInfo');
  check(init.result.capabilities.tools, 'tools capability');
  const old = await mcp.request('initialize', { protocolVersion: '1999-01-01' });
  check(old.result.protocolVersion === '2024-11-05', 'fallback protocolVersion');
  const ping = await mcp.request('ping');
  check(ping.result && !ping.error, 'ping');
  const list = await mcp.request('tools/list');
  const names = list.result.tools.map(t => t.name).sort();
  check(JSON.stringify(names) === JSON.stringify(['get_status', 'import_file', 'import_html', 'import_url']), 'tools: ' + names);
  list.result.tools.forEach(t => check(t.inputSchema && t.inputSchema.type === 'object', 'schema of ' + t.name));
  const bad = await mcp.request('does/not/exist');
  check(bad.error && bad.error.code === -32601, 'method not found');
  const badTool = await mcp.request('tools/call', { name: 'nope', arguments: {} });
  check(badTool.error && badTool.error.code === -32602, 'unknown tool error');
});

test('get_status without plugin', async () => {
  await mcp.waitForStderr(/listening on/);
  const st = await mcp.callTool('get_status');
  check(/Figma plugin: not connected/.test(st.text), st.text);
  const health = await httpJson(port, 'GET', '/health');
  check(health.status === 200 && health.json.name === 'easyhtml-mcp' && health.json.pluginConnected === false, 'health');
});

test('HTTP guards: client header, origin check, CORS preflight', async () => {
  const noHeader = await httpJson(port, 'GET', '/jobs/next');
  check(noHeader.status === 400, 'missing header should be 400, got ' + noHeader.status);
  const evil = await httpJson(port, 'GET', '/jobs/next', undefined, Object.assign({ Origin: 'https://evil.example' }, H));
  check(evil.status === 403, 'foreign origin should be 403, got ' + evil.status);
  const pre = await httpJson(port, 'OPTIONS', '/jobs/next', undefined, {
    Origin: 'null', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-easyhtml-client',
  });
  check(pre.status === 204 && pre.headers['access-control-allow-origin'] === 'null', 'preflight for origin null');
  check(/x-easyhtml-client/i.test(pre.headers['access-control-allow-headers']), 'allow-headers');
  const figma = await httpJson(port, 'GET', '/health', undefined, { Origin: 'https://www.figma.com' });
  check(figma.headers['access-control-allow-origin'] === 'https://www.figma.com', 'figma origin allowed');
});

test('import_html round trip with a polling plugin', async () => {
  const call = mcp.callTool('import_html', {
    html: '<main><h1>Olá</h1></main>', css: 'h1{color:red}', name: 'Landing',
    viewports: ['desktop', 'mobile'], theme: 'dark',
  });
  let seen;
  await fakePlugin(port, 'A', (job) => {
    seen = job;
    return { ok: true, count: 2, frames: ['Landing — Desktop 1440', 'Landing — Mobile 375'], summary: { variables: 3, textStyles: 2 }, nodeId: '1:2' };
  });
  check(seen.kind === 'html' && seen.html.includes('Olá') && seen.css === 'h1{color:red}', 'job payload');
  check(seen.name === 'Landing' && seen.theme === 'dark' && JSON.stringify(seen.viewports) === '["desktop","mobile"]', 'job options');
  const out = await call;
  check(!out.isError, out.text);
  check(/Imported into Figma: 2 frame\(s\)/.test(out.text), out.text);
  check(out.text.includes('"Landing — Mobile 375"') && out.text.includes('3 color variable(s)') && out.text.includes('1:2'), out.text);
  const st = await mcp.callTool('get_status');
  check(/Figma plugin: connected/.test(st.text), 'connected after poll: ' + st.text);
});

test('queued without plugin, then error reported via get_status(job_id)', async () => {
  const out = await mcp.callTool('import_url', { url: 'example.com/page', wait_seconds: 0 });
  check(/queued/.test(out.text), out.text);
  const id = (out.text.match(/Job (\w+)/) || [])[1];
  check(id, 'job id in text: ' + out.text);
  let seen;
  await fakePlugin(port, 'B', (job) => { seen = job; return { ok: false, error: 'CORS bloqueado' }; });
  check(seen.kind === 'url' && seen.url === 'https://example.com/page', 'url normalized: ' + seen.url);
  const st = await mcp.callTool('get_status', { job_id: id });
  check(st.isError && /CORS bloqueado/.test(st.text), st.text);
});

test('not-connected message mentions the toggle', async () => {
  // Plugin "B" polled < 5 s ago; wait until it counts as disconnected.
  await sleep(5200);
  const out = await mcp.callTool('import_html', { html: '<p>x</p>', wait_seconds: 0.3 });
  check(/queued/.test(out.text) && /Conectar agentes \(MCP\)/.test(out.text), out.text);
  await fakePlugin(port, 'C', () => ({ ok: true, count: 1, frames: ['x'] }));   // drain
});

test('validation errors are tool errors', async () => {
  const a = await mcp.callTool('import_html', { html: '<p>x</p>', viewports: ['watch'] });
  check(a.isError && /Invalid viewport/.test(a.text), a.text);
  const b = await mcp.callTool('import_html', {});
  check(b.isError && /html/.test(b.text), b.text);
  const c = await mcp.callTool('import_url', { url: 'http://exa mple.com' });
  check(c.isError, c.text);
});

test('a reloaded plugin gets its unfinished job again', async () => {
  const out = mcp.callTool('import_html', { html: '<p>retry</p>', wait_seconds: 10 });
  const first = await fakePlugin(port, 'D', () => null);          // takes it, never answers
  const busy = await httpJson(port, 'GET', '/jobs/next?client=D&busy=1', undefined, H);
  check(busy.status === 204, 'busy heartbeat');
  const again = await fakePlugin(port, 'D', () => ({ ok: true, count: 1, frames: ['retry'] }));
  check(again.id === first.id, 'job was not re-queued');
  check(/1 frame/.test((await out).text), 'retry result');
});

test('import_file inlines local CSS and images', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyhtml-mcp-'));
  fs.writeFileSync(path.join(dir, 'style.css'), '.hero{background:url(bg.png)} h1{color:#123456}');
  fs.writeFileSync(path.join(dir, 'bg.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  fs.writeFileSync(path.join(dir, 'pagina.html'),
    '<html><head><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="https://cdn.example/x.css"></head>'
    + '<body><div class="hero"><img src="bg.png"><img src="https://x.example/a.png"><h1>Oi</h1></div></body></html>');
  const call = mcp.callTool('import_file', { path: path.join(dir, 'pagina.html') });
  let seen;
  await fakePlugin(port, 'E', (job) => { seen = job; return { ok: true, count: 1, frames: ['pagina'] }; });
  await call;
  check(seen.name === 'pagina', 'default name from file: ' + seen.name);
  check(seen.html.includes('color:#123456') && !seen.html.includes('href="style.css"'), 'stylesheet inlined');
  check((seen.html.match(/data:image\/png;base64,/g) || []).length === 2, 'css url() and <img> inlined');
  check(seen.html.includes('https://cdn.example/x.css') && seen.html.includes('https://x.example/a.png'), 'absolute refs kept');
  const missing = await mcp.callTool('import_file', { path: path.join(dir, 'nao-existe.html') });
  check(missing.isError, 'missing file is an error');
});

test('second server on the same port relays to the first', async () => {
  const second = new McpClient(port);
  try {
    await second.handshake();
    await second.waitForStderr(/relaying/);
    const call = second.callTool('import_html', { html: '<p>relay</p>' });
    let seen;
    await fakePlugin(port, 'F', (job) => { seen = job; return { ok: true, count: 1, frames: ['relay'] }; });
    const out = await call;
    check(seen.html === '<p>relay</p>' && /1 frame/.test(out.text), out.text);
    const st = await second.callTool('get_status');
    check(/shared with another/.test(st.text), st.text);
  } finally { second.close(); }
});

test('port taken by another program: MCP keeps working, tools explain', async () => {
  const otherPort = await freePort();
  const other = http.createServer((q, s) => { s.writeHead(200); s.end('hello'); });
  await new Promise(r => other.listen(otherPort, '127.0.0.1', r));
  const c = new McpClient(otherPort);
  try {
    await c.handshake();
    await c.waitForStderr(/in use by another program/);
    const st = await c.callTool('get_status');
    check(/NOT running/.test(st.text), st.text);
    const out = await c.callTool('import_html', { html: '<p>x</p>' });
    check(out.isError && new RegExp(String(otherPort)).test(out.text), out.text);
    // stdout carried nothing but JSON-RPC (JSON.parse in the client would have thrown).
    check(c.stdoutLines.every(l => JSON.parse(l).jsonrpc === '2.0'), 'stdout pollution');
  } finally { c.close(); other.close(); }
});

(async () => {
  port = await freePort();
  mcp = new McpClient(port);
  let failed = 0;
  for (const t of tests) {
    const t0 = Date.now();
    try {
      await t.fn();
      console.log(`  ✓ ${t.name} (${Date.now() - t0} ms)`);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${t.name}\n    ${e.stack || e.message}`);
    }
  }
  mcp.close();
  console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
