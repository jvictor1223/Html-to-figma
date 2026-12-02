/*
 * easyHTML — utilitários de interface na página (content script).
 * Toda a UI fica num shadow root FECHADO, dentro de um host marcado com
 * data-easyhtml-ui (o serializador ignora esse host — nunca entra na captura).
 */
(() => {
  const NS = (globalThis.__easyhtml = globalThis.__easyhtml || {});
  if (NS.ui) return;

  const UI_ATTR = 'data-easyhtml-ui';
  const Z = '2147483647';

  const BASE_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .bar {
      position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center;
      max-width: calc(100vw - 32px);
      padding: 8px 10px; border-radius: 12px;
      background: #1e1b2e; color: #f4f2ff; font-size: 13px; line-height: 1.3;
      box-shadow: 0 8px 30px rgba(0,0,0,.35), 0 0 0 1px rgba(255,255,255,.08);
      pointer-events: auto; z-index: ${Z};
    }
    .bar.top { top: 16px; bottom: auto; }
    .msg { padding: 0 4px; white-space: nowrap; }
    .hint { opacity: .7; font-size: 12px; padding: 0 4px; }
    .rec { color: #ff5a5f; }
    button {
      all: unset; cursor: pointer; padding: 6px 10px; border-radius: 8px;
      background: rgba(255,255,255,.1); color: #fff; font-size: 13px; font-weight: 500; white-space: nowrap;
    }
    button:hover { background: rgba(255,255,255,.18); }
    button.primary { background: #7b61ff; }
    button.primary:hover { background: #8f7bff; }
    button[disabled] { opacity: .5; cursor: default; }
    .x { padding: 6px 8px; opacity: .8; }
  `;

  function createHost(extraCss) {
    const host = document.createElement('easyhtml-ui');
    host.setAttribute(UI_ATTR, '');
    host.style.cssText = `all: initial; position: fixed; inset: 0; z-index: ${Z}; pointer-events: none; display: block;`;
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = BASE_CSS + (extraCss || '');
    root.appendChild(style);
    (document.documentElement || document.body).appendChild(host);
    return { host, root, destroy: () => host.remove() };
  }

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'onclick') e.addEventListener('click', v);
      else if (k === 'text') e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const c of children) if (c != null) e.append(c);
    return e;
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function slug(s) {
    return String(s || 'captura').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).toLowerCase() || 'captura';
  }

  // Copia texto. Funciona inclusive em páginas http (sem navigator.clipboard),
  // desde que chamado a partir de um clique do usuário.
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* tenta o caminho antigo */ }
    let ok = false;
    const onCopy = (e) => {
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
      e.stopImmediatePropagation();
      ok = true;
    };
    document.addEventListener('copy', onCopy, true);
    try { document.execCommand('copy'); } catch (e) { /* */ }
    document.removeEventListener('copy', onCopy, true);
    return ok;
  }

  function downloadText(text, filename) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function bundleFilename(bundle) {
    const p = bundle.pages && bundle.pages[0];
    let base = p ? p.title : 'captura';
    if (bundle.kind === 'flow') base = 'fluxo-' + base;
    if (bundle.kind === 'selection') base = 'selecao-' + base;
    return slug(base) + '.easyhtml.json';
  }

  /**
   * Mostra a barra de resultado (Copiar / Baixar / Fechar) para um bundle.
   * Reaproveita `ui` (de createHost) se fornecido.
   */
  function showResultBar(json, opts) {
    opts = opts || {};
    const ui = opts.ui || createHost();
    let bundle;
    try { bundle = JSON.parse(json); } catch (e) { bundle = { pages: [] }; }
    const size = new Blob([json]).size;
    const old = ui.root.querySelector('.bar');
    if (old) old.remove();
    const msg = el('span', { class: 'msg', text: (opts.label || 'Captura pronta') + ' · ' + formatBytes(size) });
    const hint = el('span', { class: 'hint', text: 'No Figma, abra o plugin e cole (Ctrl/Cmd+V) ou carregue o arquivo.' });
    const copyBtn = el('button', {
      class: 'primary', text: 'Copiar para o Figma',
      onclick: async () => {
        const ok = await copyText(json);
        copyBtn.textContent = ok ? 'Copiado!' : 'Falhou — use Baixar';
        setTimeout(() => { copyBtn.textContent = 'Copiar para o Figma'; }, 2500);
      },
    });
    const dlBtn = el('button', { text: 'Baixar .easyhtml.json', onclick: () => downloadText(json, bundleFilename(bundle)) });
    const close = el('button', { class: 'x', title: 'Fechar', text: '✕', onclick: () => ui.destroy() });
    const bar = el('div', { class: 'bar' }, msg, copyBtn, dlBtn, close, hint);
    ui.root.appendChild(bar);
    if (opts.autoDownload) downloadText(json, bundleFilename(bundle));
    return ui;
  }

  NS.ui = { createHost, el, formatBytes, copyText, downloadText, bundleFilename, showResultBar, UI_ATTR };
})();
