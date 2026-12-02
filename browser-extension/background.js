// easyHTML — service worker (Manifest V3).
// • Busca recursos cross-origin COM os cookies do usuário (páginas logadas).
// • Orquestra capturas (página inteira, seleção, fluxo) e guarda a última.
// • Gravação de fluxo: telas em IndexedDB, captura automática ao navegar.
// • Atalho Alt+Shift+F: captura a página e baixa o .easyhtml.json.

import * as db from './lib/db.js';

const SETTLE_MS = 800;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const CONTENT_FILES = ['content/serializer.js', 'content/ui.js'];

// ───────────────────────── fetch de recursos ─────────────────────────

function guessType(url) {
  const ext = (url.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1];
  return ({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    avif: 'image/avif', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  })[(ext || '').toLowerCase()] || 'application/octet-stream';
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}

async function fetchResource(url, as, maxBytes) {
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache', redirect: 'follow' });
    if (!res.ok) return { ok: false, reason: 'http ' + res.status };
    if (as === 'text') return { ok: true, text: await res.text() };
    let type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const len = +res.headers.get('content-length');
    const limit = maxBytes || MAX_IMAGE_BYTES;
    if (len && len > limit) return { ok: false, reason: 'too-big' };
    if (/^text\/html/.test(type)) return { ok: false, reason: 'not-an-image' };
    const buf = await res.arrayBuffer();
    if (buf.byteLength > limit) return { ok: false, reason: 'too-big' };
    if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream') type = guessType(url);
    return { ok: true, dataUrl: 'data:' + type + ';base64,' + toBase64(buf) };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  }
}

// ───────────────────────── utilidades ─────────────────────────

function friendlyError(e) {
  const m = String(e && e.message || e);
  if (/cannot be scripted|Cannot access|chrome:\/\/|edge:\/\/|webstore|extensions gallery|Missing host permission|about:/i.test(m)) {
    return 'Esta página não pode ser capturada (páginas internas do navegador e a loja de extensões são bloqueadas).';
  }
  if (/No tab with id|Frame with ID 0 was removed/i.test(m)) return 'A aba foi fechada ou recarregada durante a captura.';
  return m;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16) + ':' + str.length;
}

function byteSize(str) { return new Blob([str]).size; }

function makeBundle(kind, pages) {
  return {
    format: 'easyhtml-capture',
    version: 1,
    createdAt: new Date().toISOString(),
    source: 'extension',
    kind,
    pages: pages.map((p, i) => {
      const { _stats, ...rest } = p;
      return Object.assign(rest, { id: 'c' + (i + 1) });
    }),
  };
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return Object.assign({ autoScroll: false }, settings || {});
}

async function storeLast(json) {
  let bundle;
  try { bundle = JSON.parse(json); } catch (e) { bundle = null; }
  const p = bundle && bundle.pages && bundle.pages[0];
  const meta = {
    kind: bundle ? bundle.kind : 'page',
    pages: bundle && bundle.pages ? bundle.pages.length : 0,
    title: p ? p.title : '',
    url: p ? p.url : '',
    size: byteSize(json),
    createdAt: new Date().toISOString(),
  };
  await db.setLast({ json, meta });
  return meta;
}

// Fila: uma captura por vez (evita duas serializações simultâneas).
let queue = Promise.resolve();
function enqueue(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

async function inject(tabId, files) {
  await chrome.scripting.executeScript({ target: { tabId }, files });
}

// Serializa a aba; devolve o objeto página.
async function capturePage(tabId, opts) {
  await inject(tabId, CONTENT_FILES);
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (o) => {
      try { return { page: await globalThis.__easyhtml.serialize(o) }; }
      catch (e) { return { error: String(e && e.stack || e) }; }
    },
    args: [opts || {}],
  });
  if (!res || !res.result) throw new Error('Sem resposta da página.');
  if (res.result.error) throw new Error(res.result.error);
  return res.result.page;
}

async function captureFull(tabId, opts) {
  return enqueue(async () => {
    const settings = await getSettings();
    const page = await capturePage(tabId, Object.assign({ autoScroll: settings.autoScroll }, opts || {}));
    const json = JSON.stringify(makeBundle('page', [page]));
    const meta = await storeLast(json);
    return { meta, stats: page._stats };
  });
}

async function startPicker(tabId) {
  await inject(tabId, CONTENT_FILES.concat('content/picker.js'));
  await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.__easyhtml.picker.start() });
}

async function showResultInTab(tabId, json, label, autoDownload) {
  await inject(tabId, CONTENT_FILES);
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (j, l, d) => { globalThis.__easyhtml.ui.showResultBar(j, { label: l, autoDownload: d }); },
    args: [json, label, autoDownload],
  });
}

// ───────────────────────── fluxo ─────────────────────────

async function getFlow() {
  const { flow } = await chrome.storage.local.get('flow');
  return flow || { recording: false, tabId: null };
}

async function setFlow(flow) { await chrome.storage.local.set({ flow }); }

async function setBadge(flow, count) {
  try {
    if (flow.recording) {
      await chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
      await chrome.action.setBadgeText({ text: String(count || 0) });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) { /* */ }
}

async function notifyTab(tabId, extra) {
  const flow = await getFlow();
  const count = await db.flowCount();
  await setBadge(flow, count);
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, Object.assign({ type: 'easyhtml:flowState', recording: flow.recording, count }, extra || {}));
  } catch (e) { /* barra ainda não injetada */ }
}

async function showRecorder(tabId) {
  await inject(tabId, CONTENT_FILES.concat('content/recorder.js'));
  const count = await db.flowCount();
  await chrome.scripting.executeScript({ target: { tabId }, func: (c) => { globalThis.__easyhtml.recorder.count = c; globalThis.__easyhtml.recorder.show(c); }, args: [count] });
}

// Captura uma tela do fluxo (com de-dup de URL+DOM idênticos em sequência).
async function flowCapture(tabId, manual) {
  return enqueue(async () => {
    const flow = await getFlow();
    if (!flow.recording || flow.tabId !== tabId) return { skipped: 'not-recording', count: await db.flowCount() };
    await notifyTab(tabId, { busy: true });
    try {
      const settings = await getSettings();
      const page = await capturePage(tabId, { autoScroll: manual ? settings.autoScroll : false });
      delete page._stats;
      const hash = fnv1a(page.url + '\n' + page.html);
      const last = await db.flowLast();
      if (last && last.hash === hash) {
        return { skipped: 'duplicate', count: await db.flowCount() };
      }
      await db.flowAdd({ hash, url: page.url, page });
      return { added: true, count: await db.flowCount() };
    } finally {
      await notifyTab(tabId, { busy: false });
    }
  });
}

const settleTimers = new Map();
function scheduleFlowCapture(tabId) {
  clearTimeout(settleTimers.get(tabId));
  settleTimers.set(tabId, setTimeout(async () => {
    settleTimers.delete(tabId);
    try {
      const flow = await getFlow();
      if (!flow.recording || flow.tabId !== tabId) return;
      await showRecorder(tabId);
      await flowCapture(tabId, false);
    } catch (e) { console.warn('[easyHTML] captura automática falhou:', e); }
  }, SETTLE_MS));
}

async function flowStart(tabId) {
  await db.flowClear();
  await setFlow({ recording: true, tabId, startedAt: Date.now() });
  await showRecorder(tabId);
  await flowCapture(tabId, true);
  await notifyTab(tabId);
  return { count: await db.flowCount() };
}

async function flowExport() {
  const entries = await db.flowAll();
  if (!entries.length) return null;
  const json = JSON.stringify(makeBundle('flow', entries.map((e) => e.page)));
  const meta = await storeLast(json);
  return { json, meta, count: entries.length };
}

async function flowStop(doExport) {
  const flow = await getFlow();
  await setFlow({ recording: false, tabId: null });
  await setBadge({ recording: false }, 0);
  const count = await db.flowCount();
  let exported = null;
  if (doExport && count) exported = await flowExport();
  if (flow.tabId != null && !doExport) await notifyTab(flow.tabId);
  return { count, json: exported && exported.json, meta: exported && exported.meta };
}

async function flowDiscard() {
  const flow = await getFlow();
  await setFlow({ recording: false, tabId: null });
  await db.flowClear();
  await setBadge({ recording: false }, 0);
  if (flow.tabId != null) await notifyTab(flow.tabId);
  return { count: 0 };
}

chrome.webNavigation.onCompleted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const flow = await getFlow();
  if (flow.recording && flow.tabId === d.tabId) scheduleFlowCapture(d.tabId);
});

chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const flow = await getFlow();
  if (flow.recording && flow.tabId === d.tabId) scheduleFlowCapture(d.tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const flow = await getFlow();
  if (flow.recording && flow.tabId === tabId) {
    await setFlow({ recording: false, tabId: null, stoppedBecauseTabClosed: true });
    await setBadge({ recording: false }, 0);
  }
});

// ───────────────────────── atalho de teclado ─────────────────────────

async function captureForCommand(tabId) {
  const { meta } = await captureFull(tabId);
  const last = await db.getLast();
  await showResultInTab(tabId, last.json, 'Página capturada (baixando…)', true);
  return meta;
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'capture-page') return;
  let tabId = tab && tab.id;
  if (tabId == null) {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = t && t.id;
  }
  if (tabId == null) return;
  try {
    await chrome.action.setBadgeText({ text: '…', tabId });
    await captureForCommand(tabId);
    await chrome.action.setBadgeText({ text: '✓', tabId });
    setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }).catch(() => {}), 4000);
  } catch (e) {
    console.warn('[easyHTML]', e);
    await chrome.action.setBadgeText({ text: '!', tabId }).catch(() => {});
  }
});

// ───────────────────────── mensagens ─────────────────────────

const handlers = {
  'easyhtml:fetch': (m) => fetchResource(m.url, m.as, m.maxBytes),
  'easyhtml:capturePage': (m) => captureFull(m.tabId, m.opts),
  'easyhtml:startPicker': (m) => startPicker(m.tabId).then(() => ({ ok: true })),
  'easyhtml:storeLast': (m) => storeLast(m.json).then((meta) => ({ meta })),
  'easyhtml:flowStart': (m) => flowStart(m.tabId),
  'easyhtml:flowStop': (m) => flowStop(!!m.export),
  'easyhtml:flowExport': () => flowExport().then((r) => (r ? { meta: r.meta, count: r.count } : { count: 0 })),
  'easyhtml:flowDiscard': () => flowDiscard(),
  'easyhtml:flowCaptureNow': (m, sender) => flowCapture(m.tabId != null ? m.tabId : sender.tab && sender.tab.id, true),
  'easyhtml:getState': async () => {
    const flow = await getFlow();
    const last = await db.getLast();
    return { flow, count: await db.flowCount(), last: last ? last.meta : null };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = msg && handlers[msg.type];
  if (!h) return false;
  Promise.resolve()
    .then(() => h(msg, sender))
    .then((r) => sendResponse(r === undefined ? { ok: true } : r))
    .catch((e) => sendResponse({ error: friendlyError(e) }));
  return true;
});

// Restaura o badge quando o service worker reinicia.
getFlow().then(async (flow) => setBadge(flow, await db.flowCount())).catch(() => {});

// Exposto para testes automatizados (test/run.js).
Object.assign(self, { easyhtml: { captureFull, startPicker, flowStart, flowStop, flowCapture, flowDiscard, flowExport, captureForCommand, getLast: db.getLast, fetchResource } });
