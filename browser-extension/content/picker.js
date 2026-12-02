/*
 * easyHTML — seletor de elementos (content script).
 * Passe o mouse para destacar, clique para escolher (Shift+clique: vários),
 * ↑ seleciona o elemento pai, Enter captura, Esc cancela.
 * Depende de serializer.js e ui.js (injetados antes).
 */
(() => {
  const NS = (globalThis.__easyhtml = globalThis.__easyhtml || {});
  if (NS.picker) return;

  const CSS = `
    .box { position: fixed; pointer-events: none; border: 2px solid #7b61ff; background: rgba(123,97,255,.12); border-radius: 2px; transition: all .04s linear; }
    .box.sel { border-color: #ff8a00; background: rgba(255,138,0,.12); }
    .tag { position: fixed; pointer-events: none; background: #7b61ff; color: #fff; font: 600 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; padding: 2px 6px; border-radius: 4px; white-space: nowrap; max-width: 60vw; overflow: hidden; text-overflow: ellipsis; }
    .tag.sel { background: #ff8a00; }
  `;

  let state = null;

  function describe(el) {
    let s = el.localName;
    if (el.id) s += '#' + el.id;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
    if (cls.length) s += '.' + cls.join('.');
    const r = el.getBoundingClientRect();
    return s + '  ' + Math.round(r.width) + '×' + Math.round(r.height);
  }

  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode && el.getRootNode();
    return root && root.host ? root.host : null;
  }

  function isOurs(e) {
    return e.composedPath().some((n) => n === state.ui.host);
  }

  function targetOf(e) {
    const path = e.composedPath();
    for (const n of path) if (n && n.nodeType === 1) return n;
    return null;
  }

  function placeBox(box, tag, el, label) {
    const r = el.getBoundingClientRect();
    box.style.left = r.left + 'px'; box.style.top = r.top + 'px';
    box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
    box.style.display = 'block';
    if (tag) {
      tag.textContent = label;
      tag.style.display = 'block';
      const top = r.top - 20 < 0 ? r.top + 2 : r.top - 20;
      tag.style.left = Math.max(0, r.left) + 'px';
      tag.style.top = top + 'px';
    }
  }

  function render() {
    if (!state) return;
    const { hover, selected, hoverBox, hoverTag, layer } = state;
    if (hover && !selected.includes(hover)) placeBox(hoverBox, hoverTag, hover, describe(hover));
    else { hoverBox.style.display = 'none'; hoverTag.style.display = 'none'; }
    // caixas dos selecionados
    while (layer.children.length < selected.length * 2) {
      layer.append(Object.assign(document.createElement('div'), { className: 'box sel' }));
      layer.append(Object.assign(document.createElement('div'), { className: 'tag sel' }));
    }
    while (layer.children.length > selected.length * 2) layer.lastChild.remove();
    selected.forEach((el, i) => placeBox(layer.children[i * 2], layer.children[i * 2 + 1], el, (i + 1) + ' · ' + describe(el)));
    state.captureBtn.textContent = selected.length ? `Capturar ${selected.length} elemento${selected.length > 1 ? 's' : ''}` : 'Capturar elementos';
    state.captureBtn.disabled = !selected.length;
  }

  function loop() {
    if (!state) return;
    render();
    state.raf = requestAnimationFrame(loop);
  }

  function onMove(e) {
    if (!state || state.busy) return;
    if (isOurs(e)) { state.hover = null; return; }
    state.hover = targetOf(e);
  }

  function swallow(e) {
    if (!state || state.busy || isOurs(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (!state || state.busy || isOurs(e)) return;
    swallow(e);
    const t = targetOf(e);
    if (!t || t === document.documentElement) return;
    const idx = state.selected.indexOf(t);
    if (e.shiftKey) {
      if (idx >= 0) state.selected.splice(idx, 1); else state.selected.push(t);
    } else {
      state.selected = idx >= 0 && state.selected.length === 1 ? [] : [t];
    }
    render();
  }

  function onKey(e) {
    if (!state || state.busy) return;
    if (e.key === 'Escape') { swallow(e); stop(); return; }
    if (e.key === 'Enter') { swallow(e); if (state.selected.length) capture(); return; }
    if (e.key === 'ArrowUp') {
      swallow(e);
      if (state.selected.length) {
        const last = state.selected[state.selected.length - 1];
        const p = parentOf(last);
        if (p && p !== document.documentElement) state.selected[state.selected.length - 1] = p;
      } else if (state.hover) {
        const p = parentOf(state.hover);
        if (p && p !== document.documentElement) state.selected = [p];
      }
      render();
    }
  }

  const EVENTS = [
    ['mousemove', onMove], ['pointermove', onMove], ['click', onClick],
    ['mousedown', swallow], ['mouseup', swallow], ['pointerdown', swallow], ['pointerup', swallow],
    ['dblclick', swallow], ['contextmenu', swallow], ['keydown', onKey],
  ];

  function detach() {
    for (const [type, fn] of EVENTS) window.removeEventListener(type, fn, true);
    if (state && state.raf) cancelAnimationFrame(state.raf);
  }

  function stop() {
    detach();
    if (state) state.ui.destroy();
    state = null;
  }

  async function capture() {
    const s = state;
    s.busy = true;
    s.hover = null;
    detach();
    s.layer.textContent = '';
    s.hoverBox.style.display = 'none';
    s.hoverTag.style.display = 'none';
    const roots = s.selected.slice();
    s.msg.textContent = 'Capturando ' + roots.length + ' elemento' + (roots.length > 1 ? 's' : '') + '…';
    s.captureBtn.remove();
    s.hint.remove();
    try {
      const page = await NS.serialize({ roots, autoScroll: false });
      const bundle = NS.makeBundle('selection', [page]);
      const json = JSON.stringify(bundle);
      try { await chrome.runtime.sendMessage({ type: 'easyhtml:storeLast', json }); } catch (e) { /* popup fechado não importa */ }
      NS.ui.showResultBar(json, { ui: s.ui, label: roots.length + ' elemento' + (roots.length > 1 ? 's' : '') + ' capturado' + (roots.length > 1 ? 's' : '') });
      NS.lastPickerJson = json; // usado pelos testes
    } catch (e) {
      s.msg.textContent = 'Erro na captura: ' + (e && e.message || e);
    }
    state = null;
  }

  function start() {
    if (state) return;
    const ui = NS.ui.createHost(CSS);
    const hoverBox = Object.assign(document.createElement('div'), { className: 'box' });
    const hoverTag = Object.assign(document.createElement('div'), { className: 'tag' });
    hoverBox.style.display = hoverTag.style.display = 'none';
    const layer = document.createElement('div');
    const { el } = NS.ui;
    const msg = el('span', { class: 'msg', text: 'Selecionar elementos' });
    const hint = el('span', { class: 'hint', text: 'Clique para escolher · Shift+clique: vários · ↑ pai · Enter captura · Esc cancela' });
    const captureBtn = el('button', { class: 'primary', text: 'Capturar elementos', onclick: () => { if (state && state.selected.length) capture(); } });
    const cancel = el('button', { text: 'Cancelar', onclick: () => stop() });
    const bar = el('div', { class: 'bar' }, msg, captureBtn, cancel, hint);
    ui.root.append(layer, hoverBox, hoverTag, bar);
    state = { ui, hoverBox, hoverTag, layer, msg, hint, captureBtn, selected: [], hover: null, busy: false, raf: 0 };
    for (const [type, fn] of EVENTS) window.addEventListener(type, fn, true);
    loop();
  }

  NS.picker = { start, stop, isActive: () => !!state, _select: (els) => { if (state) { state.selected = els; render(); } }, _capture: () => state && capture() };
})();
