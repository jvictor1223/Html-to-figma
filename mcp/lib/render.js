'use strict';
/*
 * Opens a page in the Chrome/Edge installed on this computer (headless), waits
 * for its JavaScript, scrolls to load lazy images and returns one
 * self-contained HTML (CSS inlined, images as data: URIs), like SingleFile.
 * The browser profile lives in a temp folder that is deleted afterwards.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const CANDIDATES = [
  process.env.EASYHTML_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];

function findBrowser() {
  return CANDIDATES.find(p => p && fs.existsSync(p)) || null;
}

class RenderError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

/** Runs inside the page: returns the serialized, self-contained document. */
async function serializePage(opts) {
  const MAX_ASSET = opts.maxAsset, budget = { left: opts.maxTotal };
  const cache = new Map();
  const toData = (abs) => {
    if (!/^https?:/i.test(abs)) return Promise.resolve(null);
    if (!cache.has(abs)) {
      cache.set(abs, (async () => {
        try {
          const r = await fetch(abs, { credentials: 'include' });
          if (!r.ok) return null;
          const b = await r.blob();
          if (b.size > MAX_ASSET || b.size > budget.left) return null;
          budget.left -= b.size;
          const d = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(null); fr.readAsDataURL(b); });
          return await recompress(d);
        } catch (e) { return null; }
      })());
    }
    return cache.get(abs);
  };
  const abs = (ref, base) => { try { return new URL(ref, base).href; } catch (e) { return ref; } };
  // Photos embedded at full resolution made 26 MB pages that crashed the plugin
  // in Figma: big images are re-encoded (max 2560px; opaque PNG becomes JPEG),
  // and <img> ones again at 2x their on-screen size.
  const encode = (src, w, h, d) => {
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(w)); cv.height = Math.max(1, Math.round(h));
    const cx = cv.getContext('2d');
    cx.drawImage(src, 0, 0, cv.width, cv.height);
    let opaque = /^data:image\/jpe?g/.test(d);
    if (!opaque) {
      const px = cx.getImageData(0, 0, cv.width, cv.height).data;
      opaque = true;
      for (let i = 3; i < px.length; i += 4 * 97) if (px[i] < 255) { opaque = false; break; }
    }
    const out = opaque ? cv.toDataURL('image/jpeg', 0.88) : cv.toDataURL('image/png');
    return out.length < d.length ? out : d;
  };
  const BIG = (d) => d && d.length >= 300000 && /^data:image\/(png|jpe?g|webp)/.test(d);
  const recompress = async (d) => {
    if (!BIG(d)) return d;
    try {
      const img = new Image(); img.src = d; await img.decode();
      const k = Math.min(1, 2560 / img.naturalWidth);
      return encode(img, img.naturalWidth * k, img.naturalHeight * k, d);
    } catch (e) { return d; }
  };
  const shrink = (el, d) => {
    try {
      if (!BIG(d) || !el.naturalWidth) return d;
      const r = el.getBoundingClientRect();
      const k = Math.min(1, Math.max(2 * r.width, 64) / el.naturalWidth, Math.max(2 * r.height, 64) / el.naturalHeight, 2560 / el.naturalWidth);
      if (k > 0.9) return d;
      return encode(el, el.naturalWidth * k, el.naturalHeight * k, d);
    } catch (e) { return d; }
  };
  const FONT = /\.(woff2?|ttf|otf|eot)(\?|#|$)/i;
  // Absolute URLs in CSS, inlining images (fonts stay as links: the plugin maps fonts by name).
  const fixCss = async (css, base) => {
    const refs = [];
    css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, ref) => { refs.push(ref.trim()); return m; });
    const map = new Map();
    await Promise.all(refs.map(async (ref) => {
      if (/^(data:|#)/i.test(ref)) return;
      const a = abs(ref, base);
      map.set(ref, FONT.test(a) ? a : ((await toData(a)) || a));
    }));
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, ref) => map.has(ref.trim()) ? `url("${map.get(ref.trim())}")` : m);
  };

  // 1. Every stylesheet (link, style, CSS-in-JS, adopted) becomes one <style>, in order.
  const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets || [])];
  const cssParts = [];
  for (const sh of sheets) {
    let text = '';
    try { text = [...sh.cssRules].map(r => r.cssText).join('\n'); } catch (e) { continue; }
    const media = sh.media && sh.media.mediaText;
    text = await fixCss(text, sh.href || location.href);
    cssParts.push(media && media !== 'all' ? `@media ${media} {\n${text}\n}` : text);
  }

  // 2. Work on a clone so the live page is untouched.
  const live = [...document.documentElement.querySelectorAll('*')];  // same order as the clone's
  const clone = document.documentElement.cloneNode(true);
  const copies = [...clone.querySelectorAll('*')];
  const jobs = [];
  live.forEach((el, i) => {
    const c = copies[i];
    if (!c) return;
    const tag = el.tagName;
    if (tag === 'IMG') {
      const src = el.currentSrc || el.src;
      c.removeAttribute('srcset'); c.removeAttribute('sizes'); c.removeAttribute('loading');
      if (src) { c.setAttribute('src', src); jobs.push(toData(src).then(d => { if (d) c.setAttribute('src', shrink(el, d)); })); }
    } else if (tag === 'SOURCE') {
      c.remove();
    } else if (tag === 'VIDEO' && el.poster) {
      jobs.push(toData(el.poster).then(d => c.setAttribute('poster', d || el.poster)));
    } else if (tag === 'CANVAS') {
      try { const img = document.createElement('img'); img.src = el.toDataURL(); img.style.cssText = getComputedStyle(el).cssText; img.width = el.width; img.height = el.height; c.replaceWith(img); } catch (e) {}
    } else if (tag === 'INPUT') {
      if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) c.setAttribute('checked', ''); else c.removeAttribute('checked'); }
      else if (el.type !== 'password') c.setAttribute('value', el.value);
    } else if (tag === 'TEXTAREA') {
      c.textContent = el.value;
    } else if (tag === 'SELECT') {
      [...c.options].forEach((o, k) => { if (k === el.selectedIndex) o.setAttribute('selected', ''); else o.removeAttribute('selected'); });
    } else if (tag === 'image' || tag === 'use') {
      const h = el.getAttribute('href') || el.getAttribute('xlink:href');
      if (h && !h.startsWith('#') && tag === 'image') jobs.push(toData(abs(h, location.href)).then(d => d && c.setAttribute('href', d)));
    }
    const st = c.getAttribute && c.getAttribute('style');
    if (st && /url\(/i.test(st)) jobs.push(fixCss(st, location.href).then(s => c.setAttribute('style', s)));
  });
  await Promise.all(jobs);

  // 3. Drop what would re-run or duplicate styles in the plugin's iframe.
  clone.querySelectorAll('script, noscript, link[rel~="stylesheet"], link[rel="preload"], link[rel="modulepreload"], style, base').forEach(n => n.remove());
  const head = clone.querySelector('head') || clone.insertBefore(document.createElement('head'), clone.firstChild);
  const base = document.createElement('base'); base.href = location.href;
  const style = document.createElement('style'); style.textContent = cssParts.join('\n');
  head.insertBefore(style, head.firstChild);
  head.insertBefore(base, head.firstChild);
  return { html: '<!DOCTYPE html>\n' + clone.outerHTML, finalUrl: location.href, title: document.title };
}

/**
 * @param {string} url  http(s) URL
 * @param {{ width?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<{ html: string, finalUrl: string, title: string }>}
 */
async function renderPage(url, opts = {}) {
  let puppeteer;
  try { puppeteer = require('puppeteer-core'); } catch (e) {
    throw new RenderError('Falta instalar as dependências do ajudante: rode "npm install" na pasta mcp.', 500);
  }
  const executablePath = findBrowser();
  if (!executablePath) throw new RenderError('Chrome ou Edge não encontrado. Instale um deles ou defina EASYHTML_CHROME.', 500);
  const width = Math.min(Math.max(Number(opts.width) || 1440, 320), 3840);
  const timeout = opts.timeoutMs || 45000;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'easyhtml-render-'));
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath, headless: true, userDataDir: profile,
      // Lets the in-page serializer read cross-origin CSS and images (local, throwaway profile).
      args: ['--disable-web-security', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width, height: 900 });
    const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
    await page.setUserAgent(ua);
    let resp;
    try {
      resp = await page.goto(url, { waitUntil: 'networkidle2', timeout });
    } catch (e) {
      if (!/timeout/i.test(e.message)) throw new RenderError('Não consegui abrir a página: ' + e.message, 502);
      // Pages that never go idle (analytics, streams): use what loaded.
    }
    if (resp && resp.status() >= 400) throw new RenderError('A página respondeu HTTP ' + resp.status() + '.', resp.status());
    // Scroll through the page so lazy images load, then back to the top.
    await page.evaluate(async () => {
      const step = Math.max(400, innerHeight * 0.8);
      for (let y = 0, i = 0; y < document.documentElement.scrollHeight && i < 60; y += step, i++) {
        scrollTo(0, y); await new Promise(r => setTimeout(r, 120));
      }
      scrollTo(0, 0); await new Promise(r => setTimeout(r, 300));
    });
    try { await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 }); } catch (e) {}
    // Videos without a poster import empty: their current frame becomes the poster.
    // (--disable-web-security keeps the canvas readable for cross-origin video.)
    await page.evaluate(async () => {
      const vids = Array.from(document.querySelectorAll('video')).filter(v => !v.getAttribute('poster')).slice(0, 30);
      await Promise.all(vids.map(async v => {
        try {
          if (v.readyState < 2) {
            v.muted = true; v.preload = 'auto';
            if (!v.currentSrc) v.load();
            await new Promise(r => { v.addEventListener('loadeddata', r, { once: true }); setTimeout(r, 4000); });
          }
          if (v.readyState < 2 || !v.videoWidth) return;
          const c = document.createElement('canvas');
          c.width = v.videoWidth; c.height = v.videoHeight;
          c.getContext('2d').drawImage(v, 0, 0);
          v.setAttribute('poster', c.toDataURL('image/jpeg', 0.85));
        } catch (e) { /* unreadable video: keep it as is */ }
      }));
    });
    return await page.evaluate(serializePage, { maxAsset: 8 * 1024 * 1024, maxTotal: 45 * 1024 * 1024 });
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

module.exports = { renderPage, findBrowser, RenderError };
