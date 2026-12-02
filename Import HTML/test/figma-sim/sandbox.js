'use strict';
/*
 * Runs code.js the way Figma's plugin sandbox does:
 *   - static checks Figma applies before running anything (SES "possible
 *     import expression rejected" / "possible HTML comment rejected"),
 *     on code.js AND on ui.html, which Figma injects as the __html__ string;
 *   - the syntax must parse as ES2017 (conservative: older Figma runtimes
 *     rejected ?. and ??; the current one is newer, but nothing is lost);
 *   - a separate realm (node:vm) with only the globals the sandbox has: no
 *     window/document/DOM, no atob/btoa, TextEncoder/TextDecoder, URL,
 *     structuredClone, localStorage, XMLHttpRequest.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createFigmaSim } = require('./figma-api');

const ROOT = path.resolve(__dirname, '..', '..');

function staticChecks(codeJs, html) {
  const problems = [];
  const rules = [
    { name: 'possible import expression rejected', re: /import\s*(?:\(|\/[/*])/gi },
    { name: 'possible HTML comment rejected', re: /<!--|-->/g },
  ];
  // Figma concatenates `__html__` (a JS string literal of ui.html) with code.js.
  // The HTML-comment rule only bites in code.js (string escaping hides it in __html__? no:
  // the scanner works on source text, and JSON.stringify keeps "<!--" as is).
  for (const [file, src, ruleNames] of [['code.js', codeJs, null], ['ui.html', html, ['possible import expression rejected']]]) {
    for (const r of rules) {
      if (ruleNames && !ruleNames.includes(r.name)) continue;
      r.re.lastIndex = 0;
      let m;
      while ((m = r.re.exec(src))) {
        const line = src.slice(0, m.index).split('\n').length;
        problems.push(`${file}:${line}: ${r.name}: ${JSON.stringify(src.slice(Math.max(0, m.index - 15), m.index + 25))}`);
      }
    }
  }
  // ES level.
  let espree = null;
  for (const p of ['espree', '/opt/node-tools/node_modules/espree']) { try { espree = require(p); break; } catch (e) {} }
  if (espree) {
    try { espree.parse(codeJs, { ecmaVersion: 2017, sourceType: 'script' }); }
    catch (e) { problems.push(`code.js:${e.lineNumber}: syntax newer than ES2017 (${e.message})`); }
  } else {
    try { new vm.Script(codeJs); } catch (e) { problems.push('code.js: syntax error ' + e.message); }
  }
  // Globals the sandbox does not have.
  const banned = ['window', 'document', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'structuredClone', 'localStorage', 'XMLHttpRequest', 'navigator', 'requestAnimationFrame', 'Blob', 'FileReader', 'URL', 'queueMicrotask', 'globalThis'];
  const stripped = codeJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');
  for (const g of banned) {
    const re = new RegExp('(^|[^.\\w$])' + g + '\\s*(\\.|\\(|\\[)', 'g');
    let m;
    while ((m = re.exec(stripped))) {
      const line = stripped.slice(0, m.index).split('\n').length;
      problems.push(`code.js:~${line}: uses "${g}", which the Figma sandbox does not provide`);
    }
  }
  return problems;
}

/**
 * Loads code.js into a fresh sandbox. Returns the sim (see figma-api.js).
 * opts: { command, fonts, clientStorage, planModesPerCollection }
 */
function loadPlugin(opts = {}) {
  const codeJs = fs.readFileSync(path.join(ROOT, 'code.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'ui.html'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const sim = createFigmaSim(Object.assign({ manifest }, opts));
  sim.console = [];
  const cons = {};
  for (const lvl of ['log', 'info', 'warn', 'error', 'debug']) cons[lvl] = (...a) => sim.console.push({ lvl, text: a.map(x => x && x.stack ? x.stack.split('\n')[0] : (typeof x === 'string' ? x : safeJson(x))).join(' ') });
  const ctx = {
    figma: sim.figma, __html__: html, console: cons,
    setTimeout, clearTimeout, setInterval, clearInterval,
    // Figma provides fetch in the sandbox (subject to networkAccess); code.js does not use it.
    fetch: async () => { throw new Error('fetch is not available in this simulator'); },
  };
  vm.createContext(ctx, { name: 'figma-plugin-sandbox' });
  // vm contexts already lack DOM; remove the Node-ish extras that leak in.
  for (const k of ['structuredClone', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'URL', 'queueMicrotask']) {
    try { vm.runInContext(`delete globalThis[${JSON.stringify(k)}]`, ctx); } catch (e) {}
  }
  sim.context = ctx;
  vm.runInContext(codeJs, ctx, { filename: path.join(ROOT, 'code.js') });
  return sim;
}

function safeJson(x) { try { return JSON.stringify(x); } catch (e) { return String(x); } }

module.exports = { loadPlugin, staticChecks, ROOT };
