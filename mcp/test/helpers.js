'use strict';
/* Shared helpers for the MCP tests: spawn the server and talk MCP over stdio. */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const SERVER = path.resolve(__dirname, '..', 'server.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

class McpClient {
  constructor(port, env) {
    this.port = port;
    this.proc = spawn(process.execPath, [SERVER], {
      env: Object.assign({}, process.env, { EASYHTML_MCP_PORT: String(port) }, env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.stderr = '';
    this.proc.stderr.on('data', d => { this.stderr += d; });
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutLines = [];
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        this.stdoutLines.push(line);
        const msg = JSON.parse(line);   // stdout must only carry JSON-RPC
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); p(msg); }
      }
    });
  }
  request(method, params, timeoutMs = 90000) {
    const id = this.nextId++;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}\n${this.stderr}`)), timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    });
  }
  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  async handshake() {
    const init = await this.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' },
    });
    this.notify('notifications/initialized');
    return init;
  }
  async callTool(name, args) {
    const r = await this.request('tools/call', { name, arguments: args || {} });
    if (r.error) throw new Error('RPC error: ' + JSON.stringify(r.error));
    return { text: r.result.content.map(c => c.text).join('\n'), isError: !!r.result.isError };
  }
  async waitForStderr(re, ms = 5000) {
    const end = Date.now() + ms;
    while (!re.test(this.stderr)) {
      if (Date.now() > end) throw new Error('stderr never matched ' + re + '\n' + this.stderr);
      await new Promise(r => setTimeout(r, 50));
    }
  }
  close() { try { this.proc.stdin.end(); } catch (e) {} try { this.proc.kill(); } catch (e) {} }
}

/** Minimal HTTP JSON client (acts as the plugin). */
function httpJson(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: Object.assign({}, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = text ? JSON.parse(text) : null; } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const check = (cond, msg) => { if (!cond) throw new Error(msg); };

module.exports = { McpClient, httpJson, freePort, check };
