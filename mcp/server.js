#!/usr/bin/env node
/*
 * easyHTML MCP server — sends HTML (or a URL) from a coding agent straight
 * into Figma through the easyHTML plugin.
 *
 *   node mcp/server.js
 *
 * Two channels in one process, no dependencies (Node 18+):
 *
 *   1. MCP over stdio (JSON-RPC 2.0, one message per line). stdout is the
 *      protocol channel: every log goes to stderr.
 *   2. A tiny HTTP server on 127.0.0.1:3845 (EASYHTML_MCP_PORT) that the
 *      plugin UI polls when "Conectar agentes (MCP)" is on:
 *        GET  /health             → { ok, name, version, pluginConnected, queue }
 *        GET  /jobs/next          → next job (200) or 204 (?busy=1: heartbeat only)
 *        POST /jobs/:id/result    → { ok, count, frames, summary, error }
 *        POST /jobs               → enqueue (used by a second MCP process, "relay")
 *        GET  /jobs/:id           → job status (relay)
 *        GET  /render?url=&width= → page rendered by a local headless Chrome,
 *                                   self-contained HTML (lib/render.js)
 *
 * When the port is taken by another easyHTML MCP process (e.g. Claude Code and
 * Cursor both started one), this process relays its jobs to that one. When it
 * is taken by something else, MCP keeps working and the tools report the
 * problem; binding is retried every 10 s.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { inlineLocalAssets } = require('./lib/inline');
const { renderPage } = require('./lib/render');

const NAME = 'easyhtml-mcp';
const VERSION = '1.0.0';
const PORT = Number(process.env.EASYHTML_MCP_PORT) || 3845;
const HOST = process.env.EASYHTML_MCP_HOST || '127.0.0.1';
const ALLOW_ANY_ORIGIN = process.env.EASYHTML_MCP_ALLOW_ORIGIN === '*';
const CLIENT_HEADER = 'x-easyhtml-client';
const CONNECTED_WINDOW_MS = 5000;   // plugin counts as connected if it polled this recently
const STALE_RUNNING_MS = 20000;     // a running job whose plugin stopped polling is re-queued
const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 600;
const MAX_BODY = 60 * 1024 * 1024;
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const VIEWPORTS = ['wide', 'desktop', 'tablet', 'mobile'];
const THEMES = ['auto', 'light', 'dark', 'both'];

function log(...args) { process.stderr.write('[easyhtml-mcp] ' + args.join(' ') + '\n'); }

// ═══════════════════════════════════════════════════════════════════════════
// Job queue (local mode)
// ═══════════════════════════════════════════════════════════════════════════

/** id → { id, kind, payload, status, createdAt, dispatchedAt, finishedAt, result, waiters } */
const jobs = new Map();
const queue = [];          // ids in 'queued' state, FIFO
let lastPollAt = 0;

function newId() { return crypto.randomBytes(6).toString('hex'); }

function enqueueLocal(kind, payload) {
  const job = { id: newId(), kind, payload, status: 'queued', createdAt: Date.now(), waiters: [] };
  jobs.set(job.id, job);
  queue.push(job.id);
  pruneJobs();
  log(`job ${job.id} queued (${kind})`);
  return job.id;
}

/** Keeps the last 100 finished jobs. */
function pruneJobs() {
  const finished = [...jobs.values()].filter(j => j.status === 'done' || j.status === 'error');
  for (const j of finished.slice(0, Math.max(0, finished.length - 100))) jobs.delete(j.id);
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id, kind: job.kind, status: job.status,
    createdAt: job.createdAt, dispatchedAt: job.dispatchedAt || null, finishedAt: job.finishedAt || null,
    position: job.status === 'queued' ? queue.indexOf(job.id) + 1 : 0,
    result: job.result || null,
  };
}

function finishJob(job, result) {
  if (!job || job.status === 'done' || job.status === 'error') return;
  const i = queue.indexOf(job.id);
  if (i >= 0) queue.splice(i, 1);
  job.status = result && result.ok ? 'done' : 'error';
  job.result = result || { ok: false, error: 'Resultado vazio.' };
  job.finishedAt = Date.now();
  log(`job ${job.id} ${job.status}`);
  const ws = job.waiters; job.waiters = [];
  ws.forEach(w => w());
}

/** client id → last time that plugin window polled. */
const clients = new Map();

/**
 * Running jobs whose plugin went away go back to the queue: either the same
 * plugin window asks for new work without being busy (it was reloaded
 * mid-import), or the window stopped polling altogether (closed).
 */
function requeueStale(idleClient) {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status !== 'running') continue;
    const seen = clients.get(job.client) || 0;
    if ((idleClient && job.client === idleClient) || now - seen > STALE_RUNNING_MS) {
      job.status = 'queued';
      job.dispatchedAt = null;
      job.client = null;
      queue.unshift(job.id);
      log(`job ${job.id} re-queued (plugin stopped working on it)`);
    }
  }
}

function nextJob(client) {
  requeueStale(client);
  while (queue.length) {
    const job = jobs.get(queue.shift());
    if (!job || job.status !== 'queued') continue;
    job.status = 'running';
    job.dispatchedAt = Date.now();
    job.client = client;
    log(`job ${job.id} dispatched to plugin`);
    return job;
  }
  return null;
}

function waitLocal(id, ms) {
  const job = jobs.get(id);
  if (!job) return Promise.resolve(null);
  if (job.status === 'done' || job.status === 'error') return Promise.resolve(publicJob(job));
  return new Promise((resolve) => {
    let t = null;
    const done = () => { clearTimeout(t); resolve(publicJob(job)); };
    job.waiters.push(done);
    t = setTimeout(() => {
      job.waiters = job.waiters.filter(w => w !== done);
      resolve(publicJob(job));
    }, ms);
  });
}

function localStatus() {
  requeueStale(null);
  return {
    ok: true, name: NAME, version: VERSION,
    pluginConnected: Date.now() - lastPollAt < CONNECTED_WINDOW_MS,
    lastPollAgoMs: lastPollAt ? Date.now() - lastPollAt : null,
    queue: queue.length,
    running: [...jobs.values()].filter(j => j.status === 'running').length,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// HTTP server (the plugin side)
// ═══════════════════════════════════════════════════════════════════════════

let httpMode = 'starting';   // 'local' | 'relay' | 'unavailable' | 'starting'
let httpError = '';
let server = null;

function originAllowed(origin) {
  if (ALLOW_ANY_ORIGIN || !origin) return true;          // non-browser clients send no Origin
  if (origin === 'null') return true;                    // Figma plugin UI iframes (and file://)
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:' && (u.hostname === 'figma.com' || u.hostname.endsWith('.figma.com'))) return true;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') return true;
  } catch (e) {}
  return false;
}

function send(res, status, body, origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-EasyHTML-Client',
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (origin && originAllowed(origin)) headers['Access-Control-Allow-Origin'] = ALLOW_ANY_ORIGIN ? '*' : origin;
  if (body === undefined || body === null) { res.writeHead(status, headers); res.end(); return; }
  headers['Content-Type'] = 'application/json; charset=utf-8';
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function handleHttp(req, res) {
  const origin = req.headers.origin;
  if (!originAllowed(origin)) return send(res, 403, { error: 'origin not allowed' });
  if (req.method === 'OPTIONS') return send(res, 204, null, origin);

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && (p === '/health' || p === '/')) return send(res, 200, localStatus(), origin);

  // Every /jobs endpoint needs the client header: a browser page can only
  // send it after a CORS preflight, which originAllowed() rejects.
  if (p.startsWith('/jobs') && !req.headers[CLIENT_HEADER]) {
    return send(res, 400, { error: 'missing X-EasyHTML-Client header' }, origin);
  }

  if (req.method === 'GET' && p === '/jobs/next') {
    lastPollAt = Date.now();
    const client = (url.searchParams.get('client') || 'anon').slice(0, 64);
    clients.set(client, lastPollAt);
    if (url.searchParams.get('busy') === '1') return send(res, 204, null, origin);
    const job = nextJob(client);
    if (!job) return send(res, 204, null, origin);
    return send(res, 200, Object.assign({ id: job.id, kind: job.kind }, job.payload), origin);
  }

  // The plugin's "Importar por link": open the page in a local headless Chrome.
  if (req.method === 'GET' && p === '/render') {
    if (!req.headers[CLIENT_HEADER]) return send(res, 400, { error: 'missing X-EasyHTML-Client header' }, origin);
    const target = url.searchParams.get('url') || '';
    if (!/^https?:\/\//i.test(target)) return send(res, 400, { error: 'url must be http(s)' }, origin);
    log(`render ${target}`);
    try {
      const out = await renderPage(target, { width: url.searchParams.get('width') });
      return send(res, 200, out, origin);
    } catch (e) {
      log(`render failed: ${e.message}`);
      return send(res, e.status && e.status >= 400 ? e.status : 502, { error: e.message }, origin);
    }
  }

  let m;
  if (req.method === 'POST' && (m = p.match(/^\/jobs\/([\w-]+)\/result$/))) {
    lastPollAt = Date.now();
    const job = jobs.get(m[1]);
    if (!job) return send(res, 404, { error: 'unknown job' }, origin);
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }, origin); }
    finishJob(job, normalizeResult(body));
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && p === '/jobs') {
    let body;
    try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }, origin); }
    if (body.kind !== 'html' && body.kind !== 'url') return send(res, 400, { error: 'kind must be html or url' }, origin);
    const id = enqueueLocal(body.kind, body.payload || {});
    return send(res, 200, { id }, origin);
  }

  if (req.method === 'GET' && (m = p.match(/^\/jobs\/([\w-]+)$/))) {
    const job = jobs.get(m[1]);
    if (!job) return send(res, 404, { error: 'unknown job' }, origin);
    return send(res, 200, publicJob(job), origin);
  }

  return send(res, 404, { error: 'not found' }, origin);
}

function normalizeResult(body) {
  const r = body && typeof body === 'object' ? body : {};
  return {
    ok: !!r.ok && !r.error,
    count: Number(r.count) || 0,
    frames: Array.isArray(r.frames) ? r.frames.map(String).slice(0, 200) : [],
    summary: r.summary && typeof r.summary === 'object' ? r.summary : {},
    nodeId: r.nodeId || null,
    viewports: Array.isArray(r.viewports) ? r.viewports : undefined,
    theme: r.theme || undefined,
    error: r.error ? String(r.error) : undefined,
  };
}

function httpGetJson(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: p, method, timeout: 5000,
      headers: Object.assign({ 'X-EasyHTML-Client': 'mcp-relay' },
        data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function startHttp() {
  if (server) return;
  const s = http.createServer((req, res) => {
    handleHttp(req, res).catch((e) => { try { send(res, 500, { error: e.message }); } catch (_) {} });
  });
  s.on('error', async (err) => {
    server = null;
    if (err && err.code === 'EADDRINUSE') {
      let other = null;
      try { other = (await httpGetJson('GET', '/health')).json; } catch (e) {}
      if (other && other.name === NAME) {
        if (httpMode !== 'relay') log(`port ${PORT} is used by another easyHTML MCP server — relaying jobs to it`);
        httpMode = 'relay';
        httpError = '';
      } else {
        if (httpMode !== 'unavailable') log(`port ${PORT} is in use by another program; the plugin cannot reach this server (set EASYHTML_MCP_PORT). Retrying every 10 s.`);
        httpMode = 'unavailable';
        httpError = `A porta ${PORT} está em uso por outro programa.`;
      }
    } else {
      httpMode = 'unavailable';
      httpError = (err && err.message) || String(err);
      log('HTTP server error: ' + httpError);
    }
    scheduleRetry();
  });
  s.listen(PORT, HOST, () => {
    server = s;
    httpMode = 'local';
    httpError = '';
    log(`plugin bridge listening on http://${HOST}:${PORT}`);
  });
}

let retryTimer = null;
function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; if (httpMode !== 'local') startHttp(); }, 10000);
  retryTimer.unref();
}

// ═══════════════════════════════════════════════════════════════════════════
// Backend: local queue or relay to the process that owns the port
// ═══════════════════════════════════════════════════════════════════════════

async function enqueue(kind, payload) {
  if (httpMode === 'relay') {
    try {
      const r = await httpGetJson('POST', '/jobs', { kind, payload });
      if (r.status === 200 && r.json && r.json.id) return r.json.id;
    } catch (e) {}
    httpMode = 'starting';
    startHttp();     // the other server may have exited: take the port over
    await new Promise(r => setTimeout(r, 200));
    if (httpMode === 'relay') throw new Error('Não foi possível enviar o job ao servidor easyHTML que usa a porta ' + PORT + '.');
  }
  return enqueueLocal(kind, payload);
}

async function waitFor(id, ms) {
  if (jobs.has(id)) return waitLocal(id, ms);
  // relay: poll the owner of the port
  const end = Date.now() + ms;
  let last = null;
  while (true) {
    try {
      const r = await httpGetJson('GET', '/jobs/' + id);
      if (r.status === 200) last = r.json;
    } catch (e) {}
    if (last && (last.status === 'done' || last.status === 'error')) return last;
    if (Date.now() >= end) return last;
    await new Promise(r => setTimeout(r, 500));
  }
}

async function status() {
  if (httpMode === 'relay') {
    try {
      const r = await httpGetJson('GET', '/health');
      if (r.json) return Object.assign({}, r.json, { mode: 'relay' });
    } catch (e) {}
  }
  return Object.assign(localStatus(), { mode: httpMode, port: PORT, error: httpError || undefined });
}

async function jobInfo(id) {
  if (jobs.has(id)) return publicJob(jobs.get(id));
  if (httpMode === 'relay') {
    try { const r = await httpGetJson('GET', '/jobs/' + id); if (r.status === 200) return r.json; } catch (e) {}
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Tools
// ═══════════════════════════════════════════════════════════════════════════

const OPTION_PROPS = {
  viewports: {
    type: 'array', items: { type: 'string', enum: VIEWPORTS }, uniqueItems: true,
    description: 'Viewports to render: wide (1920), desktop (1440), tablet (768), mobile (375). One Figma frame per viewport. Default: the plugin\'s current selection.',
  },
  theme: {
    type: 'string', enum: THEMES,
    description: 'Color scheme: auto (as the page renders), light, dark, or both (one frame per theme, light/dark modes on the color variables). Default: the plugin\'s current option.',
  },
  name: { type: 'string', description: 'Name for the created frame(s) in Figma.' },
  wait_seconds: {
    type: 'number', minimum: 0, maximum: MAX_WAIT_S,
    description: `How long to wait for Figma to finish (default ${DEFAULT_WAIT_S}). 0 = queue and return at once; check later with get_status(job_id).`,
  },
};

const TOOLS = [
  {
    name: 'import_html',
    description: 'Import an HTML document (or fragment) into the open Figma file as editable layers (frames with auto layout, text, images, variables). '
      + 'Requires the easyHTML plugin running in Figma with "Conectar agentes (MCP)" enabled in its Options. '
      + 'Use inline <style> or the css argument; external resources must be absolute URLs (or pass base_url). '
      + 'Elements with class "slide"/"slide-frame" become separate frames; otherwise the whole page becomes one frame per viewport.',
    inputSchema: {
      type: 'object',
      properties: Object.assign({
        html: { type: 'string', description: 'The HTML to import.' },
        css: { type: 'string', description: 'Extra CSS applied to the HTML.' },
        base_url: { type: 'string', description: 'Absolute URL used to resolve relative links, stylesheets and images (e.g. http://localhost:3000/).' },
      }, OPTION_PROPS),
      required: ['html'],
    },
  },
  {
    name: 'import_file',
    description: 'Import a local .html file into Figma (same as import_html, but reads the file from disk, which avoids sending large HTML through the conversation). '
      + 'Relative stylesheets (<link rel="stylesheet">) and images next to the file are inlined.',
    inputSchema: {
      type: 'object',
      properties: Object.assign({
        path: { type: 'string', description: 'Absolute path (or relative to the server\'s working directory) of the HTML file.' },
        css: { type: 'string', description: 'Extra CSS applied to the HTML.' },
      }, OPTION_PROPS),
      required: ['path'],
    },
  },
  {
    name: 'import_url',
    description: 'Import a live web page into Figma by URL (fetched by the plugin; localhost dev servers work). '
      + 'Requires the easyHTML plugin running in Figma with "Conectar agentes (MCP)" enabled. Sites that block CORS need the proxy set in the plugin Options.',
    inputSchema: {
      type: 'object',
      properties: Object.assign({
        url: { type: 'string', description: 'Page URL, e.g. https://example.com or http://localhost:5173/pricing' },
      }, OPTION_PROPS),
      required: ['url'],
    },
  },
  {
    name: 'get_status',
    description: 'Whether the Figma plugin is connected (polled in the last 5 s), the queue length, and — with job_id — the state/result of a job.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'Job id returned by an import tool.' } },
    },
  },
];

class ToolError extends Error {}

function pickOptions(args) {
  const out = {};
  if (args.viewports !== undefined) {
    const list = Array.isArray(args.viewports) ? args.viewports : [args.viewports];
    const bad = list.filter(v => !VIEWPORTS.includes(v));
    if (bad.length) throw new ToolError(`Invalid viewport(s): ${bad.join(', ')}. Use: ${VIEWPORTS.join(', ')}.`);
    if (list.length) out.viewports = [...new Set(list)];
  }
  if (args.theme !== undefined) {
    if (!THEMES.includes(args.theme)) throw new ToolError(`Invalid theme "${args.theme}". Use: ${THEMES.join(', ')}.`);
    out.theme = args.theme;
  }
  if (typeof args.name === 'string' && args.name.trim()) out.name = args.name.trim().slice(0, 200);
  return out;
}

function waitMs(args) {
  const s = args.wait_seconds === undefined ? DEFAULT_WAIT_S : Number(args.wait_seconds);
  if (!isFinite(s) || s < 0) return DEFAULT_WAIT_S * 1000;
  return Math.min(s, MAX_WAIT_S) * 1000;
}

function describeSummary(sm) {
  if (!sm) return [];
  const parts = [];
  if (sm.components) parts.push(`${sm.components} component(s), ${sm.instances || 0} instance(s)`);
  if (sm.hoverSets) parts.push(`${sm.hoverSets} hover component set(s)`);
  if (sm.variables) parts.push(`${sm.variables} color variable(s)`);
  if (sm.reused) parts.push(`${sm.reused} reused variable(s)`);
  if (sm.textStyles) parts.push(`${sm.textStyles} text style(s)`);
  if (sm.effectStyles) parts.push(`${sm.effectStyles} effect style(s)`);
  if (sm.colorStyles) parts.push(`${sm.colorStyles} color style(s)`);
  if (sm.protoLinks) parts.push(`${sm.protoLinks} prototype link(s)`);
  const subs = Object.keys(sm.fontSubstitutions || {});
  if (subs.length) parts.push('font substitutions: ' + subs.map(k => `${k} → ${sm.fontSubstitutions[k]}`).join(', '));
  return parts;
}

function describeJob(job, st) {
  if (!job) return { text: 'Job not found.', isError: true };
  if (job.status === 'done' && job.result) {
    const r = job.result;
    const lines = [`Imported into Figma: ${r.count} frame(s).`];
    if (r.frames && r.frames.length) lines.push('Frames: ' + r.frames.map(f => `"${f}"`).join(', '));
    const extras = describeSummary(r.summary);
    if (extras.length) lines.push('Also created: ' + extras.join('; ') + '.');
    if (r.nodeId) lines.push(`Figma node id: ${r.nodeId}`);
    lines.push(`Job: ${job.id}`);
    return { text: lines.join('\n') };
  }
  if (job.status === 'error') {
    return { text: `Figma import failed: ${(job.result && job.result.error) || 'unknown error'} (job ${job.id})`, isError: true };
  }
  if (job.status === 'running') {
    return { text: `Job ${job.id} is still being imported by the Figma plugin. Call get_status with job_id "${job.id}" to get the result.` };
  }
  const connected = st && st.pluginConnected;
  return {
    text: `Job ${job.id} queued (position ${job.position || 1}). `
      + (connected
        ? 'The plugin is connected but busy; it will pick the job up shortly. Call get_status with this job_id later.'
        : 'The Figma plugin is not connected: open the easyHTML plugin in Figma and enable "Conectar agentes (MCP)" in Options. The job will be imported as soon as it connects.'),
  };
}

function bridgeProblem() {
  if (httpMode === 'unavailable') {
    return `The plugin bridge is not running: ${httpError || 'HTTP server unavailable'} `
      + `Free port ${PORT} or set EASYHTML_MCP_PORT (the plugin expects ${PORT} by default).`;
  }
  return null;
}

async function runImport(kind, payload, args) {
  const problem = bridgeProblem();
  if (problem) return { text: problem, isError: true };
  const id = await enqueue(kind, payload);
  const job = await waitFor(id, waitMs(args));
  return describeJob(job, await status());
}

async function callTool(name, args) {
  args = args && typeof args === 'object' ? args : {};
  switch (name) {
    case 'import_html': {
      if (typeof args.html !== 'string' || !args.html.trim()) throw new ToolError('"html" is required.');
      const payload = Object.assign({ html: args.html }, pickOptions(args));
      if (typeof args.css === 'string' && args.css.trim()) payload.css = args.css;
      if (args.base_url) {
        if (!/^https?:\/\//i.test(args.base_url)) throw new ToolError('"base_url" must be an absolute http(s) URL.');
        payload.baseUrl = args.base_url;
      }
      return runImport('html', payload, args);
    }
    case 'import_file': {
      if (typeof args.path !== 'string' || !args.path.trim()) throw new ToolError('"path" is required.');
      const file = path.resolve(args.path);
      let html;
      try { html = fs.readFileSync(file, 'utf8'); } catch (e) { throw new ToolError(`Cannot read ${file}: ${e.message}`); }
      html = inlineLocalAssets(html, path.dirname(file));
      const payload = Object.assign({ html }, pickOptions(args));
      if (!payload.name) payload.name = path.basename(file).replace(/\.html?$/i, '');
      if (typeof args.css === 'string' && args.css.trim()) payload.css = args.css;
      return runImport('html', payload, args);
    }
    case 'import_url': {
      let u = typeof args.url === 'string' ? args.url.trim() : '';
      if (!u) throw new ToolError('"url" is required.');
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
      try { u = new URL(u).href; } catch (e) { throw new ToolError(`Invalid URL: ${args.url}`); }
      return runImport('url', Object.assign({ url: u }, pickOptions(args)), args);
    }
    case 'get_status': {
      const st = await status();
      const lines = [];
      if (st.mode === 'unavailable') lines.push('Plugin bridge: NOT running — ' + (st.error || 'unavailable'));
      else lines.push(`Plugin bridge: http://127.0.0.1:${PORT}` + (st.mode === 'relay' ? ' (shared with another easyHTML MCP process)' : ''));
      lines.push('Figma plugin: ' + (st.pluginConnected
        ? 'connected'
        : 'not connected (open easyHTML in Figma → Options → "Conectar agentes (MCP)")'));
      lines.push(`Queue: ${st.queue || 0} waiting, ${st.running || 0} importing`);
      if (args.job_id) {
        const job = await jobInfo(String(args.job_id));
        const d = describeJob(job, st);
        lines.push('', d.text);
        return { text: lines.join('\n'), isError: d.isError };
      }
      return { text: lines.join('\n') };
    }
    default:
      throw Object.assign(new Error('Unknown tool: ' + name), { rpcCode: -32602 });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// MCP over stdio (JSON-RPC 2.0, newline-delimited)
// ═══════════════════════════════════════════════════════════════════════════

function write(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { write({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { write({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }); }

async function handleRpc(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return replyError(msg && msg.id, -32600, 'Invalid Request');
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (typeof method !== 'string') {
    if (!isNotification && !('result' in msg) && !('error' in msg)) replyError(id, -32600, 'Invalid Request');
    return;    // responses to our (non-existent) requests are ignored
  }
  if (isNotification) return;   // notifications/initialized, notifications/cancelled, …

  try {
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion;
        reply(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: NAME, version: VERSION },
          instructions: 'Sends HTML or a URL into Figma through the easyHTML plugin. '
            + 'The user must have the plugin open in Figma with "Conectar agentes (MCP)" enabled (check with get_status). '
            + 'Prefer self-contained HTML with inline CSS; for files on disk use import_file.',
        });
        return;
      }
      case 'ping': reply(id, {}); return;
      case 'tools/list': reply(id, { tools: TOOLS }); return;
      case 'tools/call': {
        const name = params && params.name;
        try {
          const out = await callTool(name, params && params.arguments);
          reply(id, { content: [{ type: 'text', text: out.text }], isError: !!out.isError });
        } catch (e) {
          if (e.rpcCode) return replyError(id, e.rpcCode, e.message);
          reply(id, { content: [{ type: 'text', text: e.message || String(e) }], isError: true });
        }
        return;
      }
      case 'resources/list': reply(id, { resources: [] }); return;
      case 'prompts/list': reply(id, { prompts: [] }); return;
      default: replyError(id, -32601, 'Method not found: ' + method);
    }
  } catch (e) {
    replyError(id, -32603, (e && e.message) || 'Internal error');
  }
}

function startStdio() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { replyError(null, -32700, 'Parse error'); continue; }
      if (Array.isArray(msg)) msg.forEach(m => handleRpc(m));
      else handleRpc(msg);
    }
  });
  process.stdin.on('end', () => { log('stdin closed, exiting'); process.exit(0); });
}

if (require.main === module) {
  startHttp();
  startStdio();
  log(`v${VERSION} ready (MCP on stdio)`);
}

module.exports = { inlineLocalAssets, TOOLS };
