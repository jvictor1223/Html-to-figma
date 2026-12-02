import { getLast } from './lib/db.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function slug(s) {
  return String(s || 'captura').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).toLowerCase() || 'captura';
}

const KIND_LABEL = { page: 'Página capturada', selection: 'Seleção capturada', flow: 'Fluxo exportado' };

let tabId = null;
let lastMeta = null;

async function resolveTab() {
  const q = new URLSearchParams(location.search).get('tabId'); // usado nos testes
  if (q) return Number(q);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? tab.id : null;
}

function setStatus(text, kind) {
  const s = $('status');
  if (!text) { s.hidden = true; return; }
  s.hidden = false;
  s.className = kind || '';
  s.textContent = text;
}

function showResult(meta) {
  lastMeta = meta;
  if (!meta) { $('result').hidden = true; return; }
  $('result').hidden = false;
  $('result-title').textContent = (KIND_LABEL[meta.kind] || 'Captura pronta') + (meta.kind === 'flow' ? ` (${meta.pages} telas)` : '');
  $('result-size').textContent = formatBytes(meta.size || 0);
  $('result-sub').textContent = meta.title || meta.url || '';
  $('result-sub').title = meta.url || '';
}

function renderFlow(state) {
  const rec = state.flow && state.flow.recording;
  const recHere = rec && state.flow.tabId === tabId;
  const n = state.count || 0;
  $('btn-flow-start').hidden = rec;
  $('btn-flow-capture').hidden = !recHere;
  $('btn-flow-stop').hidden = !rec;
  $('btn-flow-export').hidden = rec || !n;
  $('btn-flow-discard').hidden = !n && !rec;
  const st = $('flow-status');
  if (rec) {
    st.innerHTML = '';
    const dot = document.createElement('span'); dot.className = 'rec'; dot.textContent = '● ';
    st.append(dot, `Gravando — ${n} ${n === 1 ? 'tela' : 'telas'}` + (recHere ? '' : ' (em outra aba)'));
  } else if (n) {
    st.textContent = `${n} ${n === 1 ? 'tela gravada' : 'telas gravadas'}`;
  } else {
    st.textContent = 'Grave várias telas em sequência.';
  }
}

async function refresh() {
  const state = await send({ type: 'easyhtml:getState' });
  if (!state || state.error) return;
  renderFlow(state);
  showResult(state.last);
}

function busy(on) {
  for (const b of document.querySelectorAll('button')) b.disabled = on;
}

async function run(label, fn) {
  busy(true);
  setStatus(label);
  try {
    const r = await fn();
    if (r && r.error) throw new Error(r.error);
    setStatus('');
    return r;
  } catch (e) {
    setStatus(String(e && e.message || e), 'err');
    return null;
  } finally {
    busy(false);
    await refresh();
  }
}

async function init() {
  tabId = await resolveTab();
  const { settings } = await chrome.storage.local.get('settings');
  $('opt-scroll').checked = !!(settings && settings.autoScroll);
  $('opt-scroll').addEventListener('change', async () => {
    const cur = (await chrome.storage.local.get('settings')).settings || {};
    cur.autoScroll = $('opt-scroll').checked;
    await chrome.storage.local.set({ settings: cur });
  });

  $('btn-page').addEventListener('click', () => run(
    $('opt-scroll').checked ? 'Rolando a página e capturando…' : 'Capturando a página…',
    () => send({ type: 'easyhtml:capturePage', tabId }),
  ));

  $('btn-pick').addEventListener('click', async () => {
    const r = await run('Abrindo o seletor…', () => send({ type: 'easyhtml:startPicker', tabId }));
    if (r) window.close(); // o usuário continua na página; a barra na página oferece Copiar/Baixar
  });

  $('btn-flow-start').addEventListener('click', () => run('Iniciando gravação…', () => send({ type: 'easyhtml:flowStart', tabId })));
  $('btn-flow-capture').addEventListener('click', () => run('Capturando a tela…', () => send({ type: 'easyhtml:flowCaptureNow', tabId })));
  $('btn-flow-stop').addEventListener('click', () => run('Parando…', () => send({ type: 'easyhtml:flowStop', export: false })));
  $('btn-flow-export').addEventListener('click', () => run('Montando o fluxo…', () => send({ type: 'easyhtml:flowExport' })));
  $('btn-flow-discard').addEventListener('click', () => run('Descartando…', () => send({ type: 'easyhtml:flowDiscard' })));

  $('btn-copy').addEventListener('click', async () => {
    const last = await getLast();
    if (!last) return;
    try {
      await navigator.clipboard.writeText(last.json);
      setStatus('Copiado! No Figma, abra o plugin e cole com Ctrl/Cmd+V.', 'ok');
    } catch (e) {
      setStatus('Não foi possível copiar (' + (e && e.message || e) + '). Use “Baixar”.', 'err');
    }
  });

  $('btn-download').addEventListener('click', async () => {
    const last = await getLast();
    if (!last) return;
    const blob = new Blob([last.json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const prefix = last.meta.kind === 'flow' ? 'fluxo-' : last.meta.kind === 'selection' ? 'selecao-' : '';
    try {
      await chrome.downloads.download({ url, filename: slug(prefix + (last.meta.title || 'captura')) + '.easyhtml.json', saveAs: false });
      setStatus('Download iniciado.', 'ok');
    } catch (e) {
      // fallback: âncora com download
      const a = document.createElement('a');
      a.href = url; a.download = slug(last.meta.title) + '.easyhtml.json';
      a.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  await refresh();
}

init();
