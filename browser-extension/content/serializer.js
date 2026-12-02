/*
 * easyHTML — serializador de página (content script, injetado sob demanda).
 *
 * Gera o `html` de uma página no formato "easyhtml-capture" v1 (ver FORMAT.md):
 * documento autocontido, sem scripts, com todo o CSS aplicado embutido, imagens
 * como data: URI e o estado atual (formulários, canvas, vídeo, iframes, shadow DOM).
 *
 * Nunca altera a página real: o documento é reconstruído nó a nó num documento
 * inerte (createHTMLDocument), lendo o estado "vivo" de cada nó em paralelo.
 *
 * Expõe globalThis.__easyhtml = { serialize, makeBundle, ... }.
 */
(() => {
  if (globalThis.__easyhtml && globalThis.__easyhtml.serialize) return;

  const NS = (globalThis.__easyhtml = globalThis.__easyhtml || {});

  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  const TOTAL_BUDGET_BYTES = 60 * 1024 * 1024;
  const MAX_IFRAME_DEPTH = 3;
  const FETCH_CONCURRENCY = 6;
  const UI_ATTR = 'data-easyhtml-ui';

  // ───────────────────────── utilidades ─────────────────────────

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function absUrl(u, base) {
    if (u == null) return u;
    const s = String(u).trim();
    if (!s) return s;
    if (/^(data|blob|about|javascript|mailto|tel|sms):/i.test(s)) return s;
    if (s[0] === '#') return s; // referência local (SVG <use>, âncoras)
    try { return new URL(s, base).href; } catch (e) { return s; }
  }

  function absSrcset(v, base) {
    return String(v).split(',').map((part) => {
      const p = part.trim();
      if (!p) return p;
      const m = p.match(/^(\S+)(\s+.*)?$/);
      return m ? absUrl(m[1], base) + (m[2] || '') : p;
    }).join(', ');
  }

  // url(...) dentro de CSS → absoluto (normalizado como url("...")).
  const CSS_URL_RE = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)'"\s]*))\s*\)/gi;
  function rewriteCssUrls(css, base, dataMap) {
    return css.replace(CSS_URL_RE, (all, dq, sq, bare) => {
      let u = dq != null ? dq : sq != null ? sq : bare;
      if (u == null) return all;
      u = u.replace(/\\(["'\\])/g, '$1');
      if (!u || u[0] === '#' || /^data:/i.test(u)) return all;
      const a = absUrl(u, base);
      const final = (dataMap && dataMap.get(a)) || a;
      return 'url("' + final.replace(/["\\\n]/g, (c) => (c === '\n' ? '' : '\\' + c)) + '")';
    });
  }

  function cssUrlsIn(value) {
    const out = [];
    if (!value || value === 'none') return out;
    let m;
    CSS_URL_RE.lastIndex = 0;
    while ((m = CSS_URL_RE.exec(value))) {
      const u = m[1] != null ? m[1] : m[2] != null ? m[2] : m[3];
      if (u && !/^data:/i.test(u) && u[0] !== '#') out.push(u.replace(/\\(["'\\])/g, '$1'));
    }
    return out;
  }

  function byteLen(s) {
    // aproximação rápida (data: URIs são ASCII)
    return s ? s.length : 0;
  }

  function hasRuntime() {
    try { return !!(globalThis.chrome && chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }

  // Busca recursos pelo service worker (host_permissions + cookies do usuário).
  // Fallback: fetch da própria página (testes sem extensão).
  async function defaultFetcher(url, as, maxBytes) {
    if (hasRuntime()) {
      try {
        const r = await chrome.runtime.sendMessage({ type: 'easyhtml:fetch', url, as, maxBytes });
        if (r) return r;
      } catch (e) { /* cai no fetch local */ }
    }
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return { ok: false, reason: 'http ' + res.status };
      if (as === 'text') return { ok: true, text: await res.text() };
      const blob = await res.blob();
      if (blob.size > maxBytes) return { ok: false, reason: 'too-big' };
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      return { ok: true, dataUrl };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) };
    }
  }

  function makeLimiter(n) {
    let active = 0;
    const queue = [];
    const next = () => {
      if (active >= n || !queue.length) return;
      active++;
      const { fn, resolve, reject } = queue.shift();
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
    };
    return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
  }

  // ───────────────────────── contexto de captura ─────────────────────────

  function makeContext(opts) {
    const fetcher = opts.fetcher || defaultFetcher;
    const limit = makeLimiter(FETCH_CONCURRENCY);
    const ctx = {
      used: 0,
      budget: opts.budget || TOTAL_BUDGET_BYTES,
      maxImage: opts.maxImageBytes || MAX_IMAGE_BYTES,
      imageCache: new Map(), // url absoluta → Promise<string|null>
      textCache: new Map(),
      stats: { images: 0, imagesInlined: 0, cssFetched: 0, failed: [] },
      fetchText(url) {
        if (!ctx.textCache.has(url)) {
          ctx.textCache.set(url, limit(() => fetcher(url, 'text', 0)).then((r) => {
            if (r && r.ok) { ctx.stats.cssFetched++; return r.text; }
            ctx.stats.failed.push(url);
            return null;
          }, () => null));
        }
        return ctx.textCache.get(url);
      },
      // Devolve data: URI ou null (mantém a URL absoluta).
      fetchImage(url) {
        if (!url || /^data:/i.test(url)) return Promise.resolve(url || null);
        if (!/^(https?|blob|file):/i.test(url)) return Promise.resolve(null);
        if (!ctx.imageCache.has(url)) {
          ctx.stats.images++;
          ctx.imageCache.set(url, limit(async () => {
            if (ctx.used >= ctx.budget) return null;
            const remaining = ctx.budget - ctx.used;
            const r = await fetcher(url, 'dataurl', Math.min(ctx.maxImage, remaining));
            if (r && r.ok && r.dataUrl) {
              const len = byteLen(r.dataUrl);
              if (ctx.used + len > ctx.budget) return null;
              ctx.used += len;
              ctx.stats.imagesInlined++;
              return r.dataUrl;
            }
            ctx.stats.failed.push(url);
            return null;
          }).catch(() => null));
        }
        return ctx.imageCache.get(url);
      },
    };
    return ctx;
  }

  // ───────────────────────── CSS ─────────────────────────

  const IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"([^"]*)"|'([^']*)')\s*([^;]*);/gi;

  // CSS em texto (folha cross-origin baixada): resolve @import e url().
  async function processCssText(text, base, ctx, depth) {
    if (!text) return '';
    text = text.replace(/@charset\s+[^;]+;/gi, '');
    const imports = [];
    text.replace(IMPORT_RE, (all, a, b, c, d, e, media) => {
      imports.push({ all, href: (a || b || c || d || e || '').trim(), media: (media || '').trim() });
      return all;
    });
    for (const imp of imports) {
      let replacement = '';
      if (depth < 8 && imp.href) {
        const abs = absUrl(imp.href, base);
        const sub = await ctx.fetchText(abs);
        if (sub != null) {
          replacement = await processCssText(sub, abs, ctx, depth + 1);
          const media = imp.media.replace(/\blayer(\([^)]*\))?/i, '').replace(/\bsupports\([^)]*\)/i, '').trim();
          if (media) replacement = '@media ' + media + ' {\n' + replacement + '\n}';
        }
      }
      text = text.replace(imp.all, () => replacement);
    }
    return rewriteCssUrls(text, base);
  }

  // Lê uma CSSStyleSheet (cssRules quando acessível — inclui insertRule de
  // CSS-in-JS; senão baixa o arquivo pelo service worker).
  async function sheetToCss(sheet, docBase, ctx, depth) {
    if (!sheet || depth > 8) return '';
    const base = sheet.href || docBase;
    let rules = null;
    try { rules = sheet.cssRules; } catch (e) { rules = null; }
    if (!rules) {
      if (!sheet.href) return '';
      const text = await ctx.fetchText(sheet.href);
      return text == null ? '' : processCssText(text, sheet.href, ctx, depth + 1);
    }
    const parts = [];
    for (const rule of Array.from(rules)) {
      if (rule.type === 3 /* IMPORT_RULE */) {
        const href = rule.href ? absUrl(rule.href, base) : null;
        let inner = '';
        if (rule.styleSheet) inner = await sheetToCss(rule.styleSheet, href || base, ctx, depth + 1);
        if (!inner && href) {
          const t = await ctx.fetchText(href);
          if (t != null) inner = await processCssText(t, href, ctx, depth + 1);
        }
        const media = rule.media && rule.media.mediaText;
        parts.push(media && media !== 'all' ? '@media ' + media + ' {\n' + inner + '\n}' : inner);
      } else {
        parts.push(rewriteCssUrls(rule.cssText, base));
      }
    }
    return parts.join('\n');
  }

  async function collectSheets(sheetList, docBase, ctx) {
    const out = [];
    for (const sheet of Array.from(sheetList || [])) {
      if (!sheet || sheet.disabled) continue;
      let media = '';
      try { media = sheet.media && sheet.media.mediaText; } catch (e) { media = ''; }
      const css = await sheetToCss(sheet, docBase, ctx, 0);
      if (css.trim()) out.push({ css, media: media && media !== 'all' ? media : '' });
    }
    return out;
  }

  // ───────────────────────── DOM ─────────────────────────

  const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'poster', 'background', 'cite', 'data', 'longdesc', 'icon', 'manifest'];
  const DROP_LINK_RELS = /\b(preload|prefetch|modulepreload|preconnect|dns-prefetch|prerender|stylesheet|serviceworker)\b/i;

  function isStylesheetLink(el) {
    return el.localName === 'link' && /\bstylesheet\b/i.test(el.getAttribute('rel') || '');
  }

  function cleanAttributes(clone, base) {
    for (const attr of Array.from(clone.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) { clone.removeAttribute(attr.name); continue; }
      if (name === 'nonce' || name === 'integrity') { clone.removeAttribute(attr.name); continue; }
      const val = attr.value;
      if (/^\s*javascript:/i.test(val) && (name === 'href' || name === 'src' || name === 'action' || name === 'formaction' || name === 'xlink:href')) {
        clone.setAttribute(attr.name, name === 'href' ? '#' : '');
        continue;
      }
      if (URL_ATTRS.includes(name) || name === 'xlink:href') {
        const v = absUrl(val, base);
        if (v !== val) {
          if (attr.namespaceURI) clone.setAttributeNS(attr.namespaceURI, attr.name, v);
          else clone.setAttribute(attr.name, v);
        }
      } else if (name === 'srcset' || name === 'imagesrcset') {
        clone.setAttribute(attr.name, absSrcset(val, base));
      }
    }
  }

  function canvasToDataUrl(canvas) {
    try {
      if (!canvas.width || !canvas.height) return null;
      return canvas.toDataURL('image/png');
    } catch (e) { return null; } // canvas "tainted"
  }

  function videoFrame(video) {
    try {
      if (video.readyState < 2 || !video.videoWidth) return null;
      const c = document.createElement('canvas');
      c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.92);
    } catch (e) { return null; }
  }

  function imgToDataUrlViaCanvas(img) {
    try {
      if (!img.complete || !img.naturalWidth) return null;
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      return c.toDataURL('image/png');
    } catch (e) { return null; }
  }

  function copyAttrsTo(from, to, skip) {
    for (const a of Array.from(from.attributes)) {
      if (skip && skip.includes(a.name.toLowerCase())) continue;
      try { to.setAttribute(a.name, a.value); } catch (e) { /* nome inválido */ }
    }
  }

  function placeholderIframe(out, live, clone) {
    const r = live.getBoundingClientRect();
    const div = out.createElement('div');
    copyAttrsTo(clone, div, ['src', 'srcdoc', 'sandbox', 'allow', 'allowfullscreen', 'loading', 'frameborder', 'referrerpolicy', 'name', 'width', 'height']);
    div.setAttribute('data-easyhtml-placeholder', 'iframe');
    if (live.src) div.setAttribute('data-src', live.src);
    const w = Math.round(r.width) || parseInt(live.getAttribute('width'), 10) || 300;
    const h = Math.round(r.height) || parseInt(live.getAttribute('height'), 10) || 150;
    const cs = getComputedStyle(live);
    const prev = (div.getAttribute('style') || '').trim();
    const style = (prev ? prev.replace(/;?$/, ';') : '') +
      'width:' + w + 'px;height:' + h + 'px;box-sizing:border-box;display:' +
      (cs.display === 'inline' ? 'inline-block' : cs.display) + ';background:#e5e7eb;';
    div.setAttribute('style', style);
    return div;
  }

  /**
   * Serializa um Document. Devolve a string HTML completa.
   * roots: Map<Element vivo, número> (captura de seleção).
   */
  async function serializeDocument(doc, ctx, depth, roots) {
    const docBase = doc.baseURI || doc.URL;
    const pageUrl = doc.URL && doc.URL !== 'about:srcdoc' && doc.URL !== 'about:blank' ? doc.URL : docBase;
    const view = doc.defaultView || window;
    const out = document.implementation.createHTMLDocument('');
    const pending = []; // promessas que preenchem atributos assíncronos
    const styleAttrEls = []; // clones com atributo style (para trocar url() por data:)
    const cssTargets = []; // { el, sheets: [{css, media}] } — preenchidos no final
    const bgUrls = new Set();

    const collectBg = (live) => {
      let cs;
      try { cs = view.getComputedStyle(live); } catch (e) { return; }
      if (!cs) return;
      for (const prop of ['background-image', 'mask-image', '-webkit-mask-image', 'list-style-image', 'border-image-source']) {
        const v = cs.getPropertyValue(prop);
        if (v && v !== 'none' && v.includes('url(')) for (const u of cssUrlsIn(v)) bgUrls.add(absUrl(u, docBase));
      }
    };

    const setImg = (clone, attrName, url, liveImg) => {
      const abs = absUrl(url, docBase);
      if (!abs) return;
      clone.setAttribute(attrName, abs);
      pending.push(ctx.fetchImage(abs).then((data) => {
        if (!data && liveImg) data = imgToDataUrlViaCanvas(liveImg);
        if (data) clone.setAttribute(attrName, data);
      }));
    };

    const shadowStyles = (shadowRoot, target) => {
      const sheets = [];
      cssTargets.push({ el: target, sheets, prepend: true });
      pending.push((async () => {
        sheets.push(...await collectSheets(shadowRoot.styleSheets, docBase, ctx));
        try { sheets.push(...await collectSheets(shadowRoot.adoptedStyleSheets, docBase, ctx)); } catch (e) { /* */ }
      })());
    };

    // Retorna o clone (ou null para descartar o nó).
    function walk(live, parentLive) {
      const type = live.nodeType;
      if (type === 3) return out.importNode(live, false); // texto
      if (type === 4) return out.createTextNode(live.data);
      if (type === 8) return null; // comentários fora
      if (type !== 1) return null;

      const tag = live.localName;
      if (live.hasAttribute && live.hasAttribute(UI_ATTR)) return null;
      if (tag === 'script' || tag === 'noscript') return null;
      if (tag === 'style') return null; // recriado a partir de styleSheets
      if (tag === 'link' && DROP_LINK_RELS.test(live.getAttribute('rel') || '')) return null;
      if (tag === 'base') return null;
      if (tag === 'meta') {
        const he = (live.getAttribute('http-equiv') || '').toLowerCase();
        if (he === 'content-security-policy' || he === 'refresh') return null;
      }
      if (tag === 'source' && parentLive && parentLive.localName === 'picture') return null; // <img> já usa currentSrc

      let clone;
      if (tag === 'template') {
        clone = out.importNode(live, true);
        cleanAttributes(clone, docBase);
        return clone;
      }
      try { clone = out.importNode(live, false); } catch (e) { return null; }
      cleanAttributes(clone, docBase);
      if (clone.hasAttribute('style')) {
        clone.setAttribute('style', rewriteCssUrls(clone.getAttribute('style'), docBase));
        styleAttrEls.push(clone);
      }
      if (roots && roots.has(live)) clone.setAttribute('data-easyhtml-root', String(roots.get(live)));
      collectBg(live);

      // ── estado/elementos especiais ──
      switch (tag) {
        case 'img': {
          const src = live.currentSrc || live.getAttribute('src') || live.src;
          clone.removeAttribute('srcset');
          clone.removeAttribute('sizes');
          clone.removeAttribute('loading');
          clone.removeAttribute('decoding');
          if (src) setImg(clone, 'src', src, live);
          break;
        }
        case 'image': { // SVG <image>
          const href = live.getAttribute('href') || live.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
          if (href) {
            clone.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
            setImg(clone, 'href', href, null);
          }
          break;
        }
        case 'input': {
          const t = (live.type || 'text').toLowerCase();
          if (t === 'checkbox' || t === 'radio') {
            if (live.checked) clone.setAttribute('checked', ''); else clone.removeAttribute('checked');
          } else if (t === 'password') {
            clone.setAttribute('value', '•'.repeat((live.value || '').length));
          } else if (t === 'file') {
            clone.removeAttribute('value');
          } else if (t === 'image') {
            if (live.src) setImg(clone, 'src', live.src, null);
          } else {
            clone.setAttribute('value', live.value == null ? '' : live.value);
          }
          break;
        }
        case 'textarea':
          clone.textContent = live.value;
          return clone; // filhos já representados pelo value
        case 'option':
          if (live.selected) clone.setAttribute('selected', ''); else clone.removeAttribute('selected');
          break;
        case 'canvas': {
          const data = canvasToDataUrl(live);
          const img = out.createElement('img');
          copyAttrsTo(clone, img, []);
          img.setAttribute('data-easyhtml-from', 'canvas');
          if (data) img.setAttribute('src', data);
          if (!img.hasAttribute('width')) img.setAttribute('width', String(live.width));
          if (!img.hasAttribute('height')) img.setAttribute('height', String(live.height));
          if (clone.hasAttribute('style')) styleAttrEls.push(img);
          if (roots && roots.has(live)) img.setAttribute('data-easyhtml-root', String(roots.get(live)));
          return img;
        }
        case 'video': {
          const img = out.createElement('img');
          copyAttrsTo(clone, img, ['src', 'poster', 'autoplay', 'controls', 'loop', 'muted', 'playsinline', 'preload', 'crossorigin']);
          img.setAttribute('data-easyhtml-from', 'video');
          const r = live.getBoundingClientRect();
          if (!img.hasAttribute('width') && r.width) img.setAttribute('width', String(Math.round(r.width)));
          if (!img.hasAttribute('height') && r.height) img.setAttribute('height', String(Math.round(r.height)));
          const cs = getComputedStyle(live);
          if (cs.objectFit === 'fill' && !(live.getAttribute('style') || '').includes('object-fit')) {
            img.setAttribute('style', (img.getAttribute('style') || '') + ';object-fit:contain');
          }
          const frame = videoFrame(live);
          if (frame) img.setAttribute('src', frame);
          else if (live.poster) setImg(img, 'src', live.poster, null);
          if (img.hasAttribute('style')) styleAttrEls.push(img);
          if (roots && roots.has(live)) img.setAttribute('data-easyhtml-root', String(roots.get(live)));
          return img;
        }
        case 'iframe':
        case 'frame': {
          let childDoc = null;
          try { childDoc = live.contentDocument; } catch (e) { childDoc = null; }
          if (childDoc && childDoc.documentElement && depth < MAX_IFRAME_DEPTH) {
            clone.removeAttribute('src');
            clone.removeAttribute('loading');
            clone.removeAttribute('sandbox');
            clone.setAttribute('srcdoc', '');
            pending.push(serializeDocument(childDoc, ctx, depth + 1, roots).then(
              (html) => clone.setAttribute('srcdoc', html),
              () => { /* mantém vazio */ }
            ));
            return clone;
          }
          const ph = placeholderIframe(out, live, clone);
          if (roots && roots.has(live)) ph.setAttribute('data-easyhtml-root', String(roots.get(live)));
          return ph;
        }
        case 'object':
        case 'embed':
          break;
        default:
          break;
      }

      // ── shadow DOM aberto → Declarative Shadow DOM ──
      const sr = live.shadowRoot; // só raízes abertas
      if (sr) {
        const tpl = out.createElement('template');
        tpl.setAttribute('shadowrootmode', 'open');
        if (sr.delegatesFocus) tpl.setAttribute('shadowrootdelegatesfocus', '');
        shadowStyles(sr, tpl.content);
        for (const child of Array.from(sr.childNodes)) {
          const c = walk(child, live);
          if (c) tpl.content.appendChild(c);
        }
        clone.appendChild(tpl);
      }

      for (const child of Array.from(live.childNodes)) {
        const c = walk(child, live);
        if (c) clone.appendChild(c);
      }
      return clone;
    }

    const rootClone = walk(doc.documentElement, null);
    let head = Array.from(rootClone.children).find((c) => c.localName === 'head');
    if (!head) { head = out.createElement('head'); rootClone.insertBefore(head, rootClone.firstChild); }

    // CSS do documento (inclui <style>, <link>, insertRule, adoptedStyleSheets).
    const docSheets = [];
    cssTargets.push({ el: head, sheets: docSheets, prepend: false });
    pending.push((async () => {
      docSheets.push(...await collectSheets(doc.styleSheets, docBase, ctx));
      try { docSheets.push(...await collectSheets(doc.adoptedStyleSheets, docBase, ctx)); } catch (e) { /* */ }
    })());

    // Pass 1: CSS, imagens <img>, iframes.
    while (pending.length) await Promise.all(pending.splice(0));

    // Imagens usadas em background/mask (estilo computado) → data: URI.
    const dataMap = new Map();
    await Promise.all(Array.from(bgUrls).map(async (u) => {
      const d = await ctx.fetchImage(u);
      if (d && d !== u) dataMap.set(u, d);
    }));

    for (const el of styleAttrEls) {
      el.setAttribute('style', rewriteCssUrls(el.getAttribute('style') || '', docBase, dataMap));
    }
    for (const t of cssTargets) {
      const frag = out.createDocumentFragment();
      for (const s of t.sheets) {
        const st = out.createElement('style');
        st.setAttribute('data-easyhtml-css', '');
        if (s.media) st.setAttribute('media', s.media);
        st.textContent = dataMap.size ? rewriteCssUrls(s.css, docBase, dataMap) : s.css;
        frag.appendChild(st);
      }
      if (t.prepend) t.el.insertBefore(frag, t.el.firstChild);
      else t.el.appendChild(frag);
    }

    // <base href> como primeiro filho do <head>.
    const baseEl = out.createElement('base');
    baseEl.setAttribute('href', pageUrl);
    head.insertBefore(baseEl, head.firstChild);
    if (!head.querySelector('meta[charset]')) {
      const meta = out.createElement('meta');
      meta.setAttribute('charset', 'utf-8');
      head.insertBefore(meta, baseEl.nextSibling);
    }

    if (depth === 0) rootClone.setAttribute('data-easyhtml-capture', '1');

    let doctype = '';
    if (doc.doctype) {
      const dt = doc.doctype;
      doctype = '<!DOCTYPE ' + dt.name +
        (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' : '') +
        (dt.systemId ? (dt.publicId ? '' : ' SYSTEM') + ' "' + dt.systemId + '"' : '') + '>';
    }
    return doctype + rootClone.outerHTML;
  }

  // ───────────────────────── rolagem para lazy-load ─────────────────────────

  async function autoScroll(opts) {
    const se = document.scrollingElement || document.documentElement;
    const startX = window.scrollX;
    const startY = window.scrollY;
    const step = Math.max(200, Math.round(window.innerHeight * 0.8));
    const deadline = Date.now() + (opts && opts.maxMs || 15000);
    let y = startY;
    let lastHeight = -1;
    for (let i = 0; i < 80 && Date.now() < deadline; i++) {
      const max = se.scrollHeight - window.innerHeight;
      if (y >= max && se.scrollHeight === lastHeight) break;
      lastHeight = se.scrollHeight;
      y = Math.min(y + step, max);
      window.scrollTo(startX, y);
      await sleep(opts && opts.stepMs || 120);
    }
    await sleep(250);
    window.scrollTo(startX, startY);
    await sleep(150);
  }

  async function waitImages(maxMs) {
    const imgs = Array.from(document.images).filter((i) => !i.complete);
    if (!imgs.length) return;
    await Promise.race([
      Promise.all(imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
      sleep(maxMs),
    ]);
  }

  // ───────────────────────── API pública ─────────────────────────

  /**
   * opts: { autoScroll?: boolean, roots?: Element[], fetcher?: fn, id?: string }
   * Devolve o objeto "página" do formato easyhtml-capture.
   */
  async function serialize(opts) {
    opts = opts || {};
    const scroll = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
    if (opts.autoScroll) {
      await autoScroll(opts);
      await waitImages(3000);
    }
    const ctx = makeContext(opts);
    let roots = null;
    if (opts.roots && opts.roots.length) {
      roots = new Map();
      // O plugin não procura marcas dentro de shadow DOM: um elemento escolhido
      // dentro de um shadow root é marcado no host de light DOM mais próximo.
      let n = 0;
      for (let el of opts.roots) {
        while (el && el.getRootNode && el.getRootNode() instanceof ShadowRoot) el = el.getRootNode().host;
        if (el && !roots.has(el)) roots.set(el, ++n);
      }
    }
    const html = await serializeDocument(document, ctx, 0, roots);
    let colorScheme = 'light';
    try { colorScheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; } catch (e) { /* */ }
    return {
      id: opts.id || 'c1',
      url: location.href,
      title: document.title || location.hostname || location.href,
      capturedAt: new Date().toISOString(),
      // largura de layout sem a barra de rolagem (o plugin renderiza sem barra)
      viewport: { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight },
      devicePixelRatio: window.devicePixelRatio || 1,
      scroll,
      colorScheme,
      selection: !!roots,
      html,
      // extra (não faz parte do contrato; ignorado pelo plugin)
      _stats: { images: ctx.stats.images, imagesInlined: ctx.stats.imagesInlined, cssFetched: ctx.stats.cssFetched, failed: ctx.stats.failed.slice(0, 20), inlinedBytes: ctx.used },
    };
  }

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

  Object.assign(NS, {
    serialize,
    makeBundle,
    autoScroll,
    _internals: { absUrl, absSrcset, rewriteCssUrls, processCssText },
    UI_ATTR,
  });
})();
