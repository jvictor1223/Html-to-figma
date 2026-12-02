'use strict';
/*
 * Makes a local HTML file self-contained for import_file: the plugin renders
 * HTML in a sandboxed iframe and cannot read the agent's disk, so relative
 * stylesheets become <style> blocks and relative images / fonts become data:
 * URIs. Absolute URLs (http, https, //, data:) are left untouched.
 */
const fs = require('fs');
const path = require('path');

const MAX_ASSET = 15 * 1024 * 1024;
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', css: 'text/css',
};

function isRelative(ref) {
  return !!ref && !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref);
}

/** Reads a local file referenced from `dir`; null when missing or too big. */
function readLocal(ref, dir) {
  try {
    const clean = decodeURIComponent(ref.split(/[?#]/)[0]);
    const file = path.resolve(dir, clean.replace(/^\/+/, ''));
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_ASSET) return null;
    return { file, bytes: fs.readFileSync(file) };
  } catch (e) { return null; }
}

function dataUri(ref, dir) {
  const got = readLocal(ref, dir);
  if (!got) return null;
  const ext = path.extname(got.file).slice(1).toLowerCase();
  return `data:${MIME[ext] || 'application/octet-stream'};base64,${got.bytes.toString('base64')}`;
}

/** Rewrites relative url(...) and @import inside CSS that lives in `dir`. */
function inlineCss(css, dir, depth) {
  css = css.replace(/@import\s+(?:url\()?\s*(['"]?)([^'")\s;]+)\1\s*\)?\s*;/g, (m, q, ref) => {
    if (!isRelative(ref) || depth > 4) return m;
    const got = readLocal(ref, dir);
    if (!got) return m;
    return inlineCss(got.bytes.toString('utf8'), path.dirname(got.file), depth + 1);
  });
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, ref) => {
    if (!isRelative(ref.trim())) return m;
    const uri = dataUri(ref.trim(), dir);
    return uri ? `url("${uri}")` : m;
  });
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]) : null;
}

function inlineLocalAssets(html, dir) {
  // <link rel="stylesheet" href="local.css">
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const rel = (attr(tag, 'rel') || '').toLowerCase();
    const href = attr(tag, 'href');
    if (!/\bstylesheet\b/.test(rel) || !isRelative(href)) return tag;
    const got = readLocal(href, dir);
    if (!got) return tag;
    const media = attr(tag, 'media');
    const css = inlineCss(got.bytes.toString('utf8'), path.dirname(got.file), 0);
    return `<style${media ? ` media="${media}"` : ''}>\n${css}\n</style>`;
  });
  // <style> blocks may reference local fonts / images too.
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, b) => a + inlineCss(css, dir, 0) + b);
  // src / poster on media tags, and style="...url(...)" attributes.
  html = html.replace(/<(img|source|video|image|input)\b[^>]*>/gi, (tag) => {
    return tag.replace(/(\s(?:src|poster|href|xlink:href)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, whole, d, s) => {
      const ref = d !== undefined ? d : s;
      if (!isRelative(ref)) return m;
      const uri = dataUri(ref, dir);
      return uri ? `${pre}"${uri}"` : m;
    });
  });
  html = html.replace(/(\sstyle\s*=\s*)"([^"]*url\([^"]*)"/gi, (m, pre, css) =>
    `${pre}"${inlineCss(css.replace(/&quot;/g, "'"), dir, 0).replace(/"/g, "'")}"`);
  return html;
}

module.exports = { inlineLocalAssets };
