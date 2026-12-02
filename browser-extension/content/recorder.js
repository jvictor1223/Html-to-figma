/*
 * easyHTML — barra flutuante de gravação de fluxo (content script).
 * O estado (lista de telas) vive no service worker; esta barra só mostra e
 * envia comandos. Depende de ui.js.
 */
(() => {
  const NS = (globalThis.__easyhtml = globalThis.__easyhtml || {});
  if (NS.recorder) return;

  let ui = null;
  let parts = null;

  const send = (msg) => chrome.runtime.sendMessage(msg);

  function plural(n) { return n + (n === 1 ? ' tela' : ' telas'); }

  function show(count) {
    if (!ui || !ui.host.isConnected) {
      ui = NS.ui.createHost();
      const { el } = NS.ui;
      const msg = el('span', { class: 'msg' });
      const dot = el('span', { class: 'rec', text: '●' });
      const label = el('span', { text: '' });
      msg.append(dot, ' ', label);
      const captureBtn = el('button', { class: 'primary', text: 'Capturar esta tela', onclick: captureNow });
      const stopBtn = el('button', { text: 'Parar', onclick: stopRec });
      const bar = el('div', { class: 'bar top' }, msg, captureBtn, stopBtn);
      ui.root.appendChild(bar);
      parts = { label, captureBtn, stopBtn, bar };
    }
    update(count);
  }

  function update(count, busy) {
    if (!parts) return;
    parts.label.textContent = 'Gravando fluxo — ' + plural(count || 0);
    parts.captureBtn.disabled = !!busy;
    parts.captureBtn.textContent = busy ? 'Capturando…' : 'Capturar esta tela';
  }

  async function captureNow() {
    update(NS.recorder.count, true);
    try {
      const r = await send({ type: 'easyhtml:flowCaptureNow' });
      if (r && typeof r.count === 'number') NS.recorder.count = r.count;
    } finally {
      update(NS.recorder.count, false);
    }
  }

  async function stopRec() {
    parts.label.textContent = 'Preparando o fluxo…';
    parts.captureBtn.remove();
    parts.stopBtn.remove();
    const r = await send({ type: 'easyhtml:flowStop', export: true });
    if (r && r.json) {
      const n = (r.count || 0);
      NS.ui.showResultBar(r.json, { ui, label: 'Fluxo com ' + plural(n) });
      // "Descartar" extra na barra de resultado
      const bar = ui.root.querySelector('.bar');
      const discard = NS.ui.el('button', {
        text: 'Descartar', onclick: async () => { await send({ type: 'easyhtml:flowDiscard' }); hide(); },
      });
      bar.insertBefore(discard, bar.querySelector('.x'));
    } else {
      hide();
    }
    ui = null; parts = null;
  }

  function hide() {
    if (ui) ui.destroy();
    ui = null; parts = null;
  }

  NS.recorder = { show, update, hide, count: 0 };

  // Mensagens do service worker
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'easyhtml:flowState') {
      if (msg.recording) { NS.recorder.count = msg.count; show(msg.count); update(msg.count, msg.busy); }
      else hide();
    }
  });
})();
