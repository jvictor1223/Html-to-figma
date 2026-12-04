// ============================================================================
// easyHTML · code.js v4.0
// ----------------------------------------------------------------------------
// Figma runtime (sandbox, no DOM access).
// Consumes the Intermediate Representation (IR) produced by ui.html and
// constructs native Figma nodes via the plugin API.
//
// Architecture:
//   ui.html    → renders HTML in an iframe, walks the DOM with getComputedStyle,
//                produces a pure-JSON IR tree and posts it via parent.postMessage.
//   code.js    → receives the IR, resolves fonts, creates FrameNode/TextNode/
//                RectangleNode/SvgNode, and attaches the result to the canvas.
//
// Design rules:
//   1. getComputedStyle in ui.html is the ONLY source of geometric/style truth.
//   2. Every numeric property is validated before being written to a Figma node
//      (NaN propagates silently in the Figma API and produces corrupted layouts).
//   3. loadFontAsync must complete BEFORE createText() or any text-property
//      mutation — pre-scan the full IR tree and load every font up-front.
//   4. Error boundaries wrap every child build so a single malformed node cannot
//      abort the entire import.
//   5. Order of operations is mandatory:
//      createNode → setStyle → appendChild → applyChildSizing (for flex children).
// ============================================================================
'use strict';

figma.showUI(__html__, { width: 520, height: 640, title: 'easyHTML - by JoCalix', themeColors: true });

// Quick actions: "easyHTML" + a URL typed in the parameter field imports it
// straight away (html.to.design offers the same from Figma's quick actions).
// The UI may not be listening yet when 'run' fires, so the URL is held until
// the UI asks for its settings (its first message).
var _pendingQuickUrl = null;
var _uiReady = false;
figma.on('run', function (event) {
  var url = event && event.parameters && event.parameters.url;
  if (!url) return;
  if (_uiReady) figma.ui.postMessage({ type: 'quick-import-url', url: String(url) });
  else _pendingQuickUrl = String(url);
});
figma.parameters.on('input', function (ev) {
  var q = (ev.query || '').trim();
  ev.result.setSuggestions(q ? [q] : []);
});


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 1 — CONSTANTS & MAPPINGS
// ═══════════════════════════════════════════════════════════════════════════

/** Minimum dimension Figma accepts on resize(). */
var MIN_SIZE = 0.01;

/** Sentinel from ui.html meaning "no max constraint". */
var MAX_CONSTRAINT_SENTINEL = 1e9;

/** CSS justify-content → Figma primaryAxisAlignItems. */
var JUSTIFY_MAP = {
  'flex-start':    'MIN',
  'start':         'MIN',
  'flex-end':      'MAX',
  'end':           'MAX',
  'center':        'CENTER',
  'space-between': 'SPACE_BETWEEN',
  'space-around':  'SPACE_BETWEEN',
  'space-evenly':  'SPACE_BETWEEN',
  'normal':        'MIN',
  'stretch':       'MIN',
};

/** CSS align-items / align-self → Figma counterAxisAlignItems / layoutAlign. */
var ALIGN_MAP = {
  'flex-start': 'MIN',
  'start':      'MIN',
  'flex-end':   'MAX',
  'end':        'MAX',
  'center':     'CENTER',
  'stretch':    'MIN',
  'baseline':   'MIN',
  'normal':     'MIN',
};

/** CSS text-align → Figma textAlignHorizontal. */
var TEXT_ALIGN_MAP = {
  left:    'LEFT',
  right:   'RIGHT',
  center:  'CENTER',
  justify: 'JUSTIFIED',
  start:   'LEFT',
  end:     'RIGHT',
};

/** CSS text-transform → Figma textCase. */
var TEXT_CASE_MAP = {
  uppercase:  'UPPER',
  lowercase:  'LOWER',
  capitalize: 'TITLE',
  none:       'ORIGINAL',
};

/** CSS mix-blend-mode → Figma BlendMode. Only non-NORMAL values are written. */
var BLEND_MODE_MAP = {
  'multiply':    'MULTIPLY',
  'screen':      'SCREEN',
  'overlay':     'OVERLAY',
  'darken':      'DARKEN',
  'lighten':     'LIGHTEN',
  'color-dodge': 'COLOR_DODGE',
  'color-burn':  'COLOR_BURN',
  'hard-light':  'HARD_LIGHT',
  'soft-light':  'SOFT_LIGHT',
  'difference':  'DIFFERENCE',
  'exclusion':   'EXCLUSION',
  'hue':         'HUE',
  'saturation':  'SATURATION',
  'color':       'COLOR',
  'luminosity':  'LUMINOSITY',
};

/**
 * Applies CSS mix-blend-mode to a Figma node.
 * Only writes when the mode is non-normal to avoid unnecessary API calls.
 * @param {SceneNode} node
 * @param {string} [cssMode] - value from ir.mixBlendMode or ir.styles.mixBlendMode
 */
function applyBlendMode(node, cssMode) {
  if (!cssMode || cssMode === 'normal') return;
  var figmaMode = BLEND_MODE_MAP[cssMode];
  if (figmaMode) try { node.blendMode = figmaMode; } catch (e) {}
}

/** Per-family whitelist for fonts that don't follow the standard weight map. */
var FAMILY_STYLES = {
  // DM Serif Display ships only Regular + Italic — attempting to load Bold
  // would throw, so clamp every weight to the available styles.
  'DM Serif Display': {
    normal: { any: 'Regular' },
    italic: { any: 'Italic' },
  },
};


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 2 — NUMBER SAFETY HELPERS
//
// Figma throws or silently corrupts layout when a NaN or a value < 0.01 is
// written to a numeric property. These helpers centralize validation so every
// property mutation passes through a filter.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Returns `n` if it's a finite number, otherwise `fallback`.
 * @param {*} n
 * @param {number} fallback
 * @returns {number}
 */
function safeNumber(n, fallback) {
  return (typeof n === 'number' && isFinite(n)) ? n : fallback;
}

/**
 * Safe resize — clamps to MIN_SIZE and rounds to 2 decimal places.
 * Figma resize() throws on NaN, Infinity, or values < 0.01.
 * @param {SceneNode} node
 * @param {number} w
 * @param {number} h
 */
function safeResize(node, w, h) {
  var rw = Math.max(MIN_SIZE, Math.round(safeNumber(w, MIN_SIZE) * 100) / 100);
  var rh = Math.max(MIN_SIZE, Math.round(safeNumber(h, MIN_SIZE) * 100) / 100);
  try { node.resize(rw, rh); } catch (e) { /* unresizable node — skip */ }
}

/** Clamps to [0, 1]; Figma rejects colors, opacities and stop positions outside it. */
function unit01(n, fallback) {
  return Math.max(0, Math.min(1, safeNumber(n, fallback)));
}

/** Figma's layoutGrow only takes integers ("Expected int"): flex-grow .5 → 1. */
function growValue(g) {
  var n = safeNumber(g, 0);
  return n > 0 ? Math.max(1, Math.round(n)) : 0;
}

/**
 * node.fills = fills, without losing every layer to one bad paint: Figma
 * validates the whole array and rejects it all when a single paint is invalid
 * (background colour and images included). On rejection, the paints that
 * Figma accepts on their own are kept.
 */
function setFillsSafe(node, fills) {
  try { node.fills = fills; return true; } catch (e) {}
  var ok = [];
  for (var i = 0; i < fills.length; i++) {
    try { node.fills = ok.concat([fills[i]]); ok.push(fills[i]); } catch (e2) {}
  }
  try { node.fills = ok; } catch (e3) {}
  return false;
}

/** Safe horizontal sizing — wraps try/catch (Figma throws on non-layout nodes). */
function setSizingH(node, value) {
  try { node.layoutSizingHorizontal = value; } catch (e) {}
}

/** Safe vertical sizing — wraps try/catch. */
function setSizingV(node, value) {
  try { node.layoutSizingVertical = value; } catch (e) {}
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 3 — COLOR UTILITIES
//
// The IR delivers colors as objects { r, g, b, a } with channels in [0..1].
// This section converts them to Figma's SolidPaint shape and wraps
// error-tolerant accessors so missing colors produce empty fill arrays rather
// than throwing.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Converts an IR color to a Figma SolidPaint.
 * @param {{r:number,g:number,b:number,a?:number}|null} c
 * @returns {{type:string,color:object,opacity:number}|null}
 */
function toPaint(c) {
  if (!c) return null;
  return {
    type: 'SOLID',
    color: {
      r: unit01(c.r, 0),
      g: unit01(c.g, 0),
      b: unit01(c.b, 0),
    },
    opacity: (c.a !== undefined) ? unit01(c.a, 1) : 1,
  };
}

/** Returns a fills array (possibly empty — never null, which Figma rejects). */
function asFills(c) {
  var p = toPaint(c);
  return p ? [p] : [];
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 4 — FONT SYSTEM
//
// getComputedStyle returns numeric weights (400, 700) and CSS fontStyle
// ('normal', 'italic'). Figma requires exact style strings like "Bold Italic".
// This section:
//   - maps numeric weight + italic → Figma style string
//   - handles per-family whitelists for families that don't ship every style
//   - loads fonts with cascading fallbacks (cache-aware)
//   - pre-loads every font that appears in the IR before building any text node
// ═══════════════════════════════════════════════════════════════════════════

/** Key: "family\x00style". Value: true once loadFontAsync resolved. */
var _fontCache = {};

/**
 * CSS numeric weight → Figma style name.
 * 100=Thin, 200=Extra Light, 300=Light, 400=Regular, 500=Medium,
 * 600=Semi Bold, 700=Bold, 800=Extra Bold, 900=Black.
 * @param {number|string} weight
 * @param {boolean} italic
 * @returns {string}
 */
function weightToStyle(weight, italic) {
  var n = parseInt(weight, 10) || 400;
  var s =
    n >= 900 ? 'Black'       :
    n >= 800 ? 'Extra Bold'  :
    n >= 700 ? 'Bold'        :
    n >= 600 ? 'Semi Bold'   :
    n >= 500 ? 'Medium'      :
    n >= 400 ? 'Regular'     :
    n >= 300 ? 'Light'       :
    n >= 200 ? 'Extra Light' :
    n >= 100 ? 'Thin'        : 'Regular';
  if (italic) s = (s === 'Regular') ? 'Italic' : (s + ' Italic');
  return s;
}

/**
 * Resolves the Figma style string for a (family, weight, fontStyle) triple.
 * Consults FAMILY_STYLES first (per-family whitelist), then falls back to the
 * generic numeric mapper.
 * @param {string} family
 * @param {number|string} weight
 * @param {string} fontStyle - 'normal' | 'italic' | 'oblique'
 * @returns {string}
 */
function resolveStyle(family, weight, fontStyle) {
  var italic = fontStyle === 'italic' || fontStyle === 'oblique';
  var map    = FAMILY_STYLES[family];
  if (map) {
    var axis = italic ? map.italic : map.normal;
    if (axis) return axis[parseInt(weight, 10)] || axis.any || 'Regular';
  }
  return weightToStyle(weight, italic);
}

/**
 * Loads a font with cascading fallbacks. Caches results.
 * Returns the { family, style } object that actually loaded.
 * Never throws — guaranteed to return at least Inter Regular.
 * @param {string} family
 * @param {number|string} weight
 * @param {string} fontStyle
 * @returns {Promise<{family:string, style:string}>}
 */
// ── Font resolution against the fonts Figma actually has ────────────────────
// html.to.design maps missing fonts to available ones; we do the same:
//   1. user mapping (UI "Fontes ausentes" panel, saved per site)
//   2. first family of the CSS font-family stack that Figma has installed
//   3. CSS generic families (sans-serif, serif, monospace…) → common fonts
//   4. Inter
// Styles are matched by nearest weight + italic instead of exact names, so a
// family that only ships "Medium" and "Bold" still gets the closest one.

/** lowercased family → { family, styles: [style names] } */
var _availFonts = null;
/** requested family (lowercase) → family actually used, for the summary. */
var _fontSubstitutions = {};
/** user mapping from the UI: lowercased CSS family → Figma family. */
var _fontMap = {};

var GENERIC_FAMILIES = {
  'sans-serif':         ['Inter', 'Roboto', 'Arial', 'Helvetica'],
  'system-ui':          ['Inter', 'SF Pro Text', 'Segoe UI', 'Roboto'],
  '-apple-system':      ['SF Pro Text', 'Inter'],
  'blinkmacsystemfont': ['SF Pro Text', 'Inter'],
  'ui-sans-serif':      ['Inter', 'Roboto'],
  'serif':              ['Noto Serif', 'Georgia', 'Times New Roman', 'Merriweather', 'PT Serif'],
  'ui-serif':           ['Noto Serif', 'Georgia'],
  'monospace':          ['JetBrains Mono', 'Roboto Mono', 'Source Code Pro', 'IBM Plex Mono', 'Courier New'],
  'ui-monospace':       ['JetBrains Mono', 'Roboto Mono', 'SF Mono', 'Menlo'],
  'cursive':            ['Caveat', 'Dancing Script', 'Comic Neue'],
  'fantasy':            ['Bebas Neue', 'Impact'],
  'emoji':              ['Noto Color Emoji', 'Apple Color Emoji'],
};

/**
 * Common system fonts that Figma usually lacks (no local font helper) →
 * the generic family they stand for, so "Times New Roman" (the browser's
 * default when a page sets no font) stays a serif instead of becoming Inter.
 */
var SYSTEM_FONT_GENERIC = {
  'times new roman': 'serif', 'times': 'serif', 'georgia': 'serif', 'cambria': 'serif', 'garamond': 'serif',
  'courier new': 'monospace', 'courier': 'monospace', 'consolas': 'monospace', 'menlo': 'monospace',
  'monaco': 'monospace', 'sf mono': 'monospace', 'lucida console': 'monospace',
  'comic sans ms': 'cursive', 'impact': 'fantasy',
};

/** Scripts Inter and most Latin fonts don't cover → Noto family per script. */
var SCRIPT_FONTS = [
  { re: /[぀-ヿㇰ-ㇿ]/, fonts: ['Noto Sans JP'] },
  { re: /[가-힯ᄀ-ᇿ㄰-㆏]/, fonts: ['Noto Sans KR'] },
  { re: /[一-鿿㐀-䶿]/, fonts: ['Noto Sans SC', 'Noto Sans TC', 'Noto Sans JP'] },
  { re: /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/, fonts: ['Noto Sans Arabic', 'Noto Naskh Arabic'] },
  { re: /[֐-׿]/, fonts: ['Noto Sans Hebrew'] },
  { re: /[฀-๿]/, fonts: ['Noto Sans Thai'] },
  { re: /[ऀ-ॿ]/, fonts: ['Noto Sans Devanagari'] },
  { re: /[ঀ-৿]/, fonts: ['Noto Sans Bengali'] },
  { re: /[஀-௿]/, fonts: ['Noto Sans Tamil'] },
];

async function loadAvailableFonts() {
  if (_availFonts) return _availFonts;
  _availFonts = {};
  try {
    var list = await figma.listAvailableFontsAsync();
    for (var i = 0; i < list.length; i++) {
      var fn = list[i].fontName;
      var k = fn.family.toLowerCase();
      if (!_availFonts[k]) _availFonts[k] = { family: fn.family, styles: [] };
      _availFonts[k].styles.push(fn.style);
    }
  } catch (e) { /* keep empty map → old behaviour (try-load) */ }
  return _availFonts;
}

function cleanFamily(name) {
  return String(name || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

function availableFamily(name) {
  if (!_availFonts) return null;
  var e = _availFonts[cleanFamily(name).toLowerCase()];
  return e ? e.family : null;
}

function firstAvailable(names) {
  for (var i = 0; i < names.length; i++) {
    var f = availableFamily(names[i]);
    if (f) return f;
  }
  return null;
}

/** Figma style name → { weight, italic }. */
function parseStyleName(style) {
  var s = String(style).toLowerCase().replace(/[\s_-]+/g, '');
  var italic = /italic|oblique/.test(s);
  var w = 400;
  if (/hairline|thin/.test(s)) w = 100;
  else if (/extralight|ultralight/.test(s)) w = 200;
  else if (/light/.test(s)) w = 300;
  else if (/medium/.test(s)) w = 500;
  else if (/semibold|demibold/.test(s)) w = 600;
  else if (/extrabold|ultrabold/.test(s)) w = 800;
  else if (/black|heavy/.test(s)) w = 900;
  else if (/bold/.test(s)) w = 700;
  var m = s.match(/(\d{3})/);
  if (m) w = parseInt(m[1], 10);
  var odd = /condensed|narrow|compressed|expanded|extended|wide|display|caption|text$|small/.test(s);
  return { weight: w, italic: italic, odd: odd };
}

/** Nearest available style for a CSS weight / italic flag. */
function pickStyle(family, weight, italic) {
  var e = _availFonts && _availFonts[family.toLowerCase()];
  if (!e || !e.styles.length) return weightToStyle(weight, italic);
  var target = parseInt(weight, 10) || 400;
  var best = null, bestScore = Infinity;
  for (var i = 0; i < e.styles.length; i++) {
    var p = parseStyleName(e.styles[i]);
    var score = Math.abs(p.weight - target) + (p.italic !== italic ? 1000 : 0) + (p.odd ? 60 : 0);
    // CSS rule: for weights > 500 prefer heavier on ties, otherwise lighter.
    if (p.weight !== target) score += (target > 500 ? (p.weight < target ? 1 : 0) : (p.weight > target ? 1 : 0));
    if (score < bestScore) { bestScore = score; best = e.styles[i]; }
  }
  return best;
}

/**
 * CSS (family stack, weight, style) → Figma { family, style } that exists.
 * Records substitutions so the UI can report them.
 */
function resolveFontName(family, weight, fontStyle, stack) {
  var italic = fontStyle === 'italic' || fontStyle === 'oblique';
  var names = (stack && stack.length ? stack : [family || 'Inter']).map(cleanFamily).filter(Boolean);
  var requested = names[0] || 'Inter';
  var chosen = null;

  // 0. the requested font is installed now: it wins over an old mapping
  chosen = availableFamily(requested);
  // 1. explicit user mapping for any family in the stack (first wins)
  for (var i = 0; i < names.length && !chosen; i++) {
    var mapped = _fontMap[names[i].toLowerCase()];
    if (mapped && (!_availFonts || availableFamily(mapped))) chosen = availableFamily(mapped) || mapped;
  }
  // 2/3. installed family or generic keyword, in stack order
  for (var j = 0; j < names.length && !chosen; j++) {
    chosen = availableFamily(names[j]);
    if (!chosen && GENERIC_FAMILIES[names[j].toLowerCase()]) chosen = firstAvailable(GENERIC_FAMILIES[names[j].toLowerCase()]);
  }
  // 3b. a known system font that is missing → its generic family
  for (var g = 0; g < names.length && !chosen && _availFonts && Object.keys(_availFonts).length; g++) {
    var gen = SYSTEM_FONT_GENERIC[names[g].toLowerCase()];
    if (gen) chosen = firstAvailable(GENERIC_FAMILIES[gen]);
  }
  // Old behaviour when the font list is unavailable: trust the first name.
  if (!chosen && (!_availFonts || !Object.keys(_availFonts).length)) chosen = requested;
  if (!chosen) chosen = availableFamily('Inter') || 'Inter';

  if (chosen.toLowerCase() !== requested.toLowerCase() && !GENERIC_FAMILIES[requested.toLowerCase()]) {
    _fontSubstitutions[requested] = chosen;
  }
  return { family: chosen, style: FAMILY_STYLES[chosen] ? resolveStyle(chosen, weight, fontStyle) : pickStyle(chosen, weight, italic) };
}

/** After characters are set: give non-Latin runs a font that has the glyphs. */
async function applyScriptFallbacks(t) {
  var text = t.characters;
  if (!text || /^[\u0000-׿Ḁ-⃏]*$/.test(text)) return; // Latin/Greek/Cyrillic only
  // Han ideographs follow the language around them: Japanese when the text
  // has kana, Korean when it has Hangul, Chinese otherwise.
  var hasKana = SCRIPT_FONTS[0].re.test(text), hasHangul = SCRIPT_FONTS[1].re.test(text);
  for (var si = 0; si < SCRIPT_FONTS.length; si++) {
    var sf = SCRIPT_FONTS[si];
    if (!sf.re.test(text)) continue;
    var candidates = sf.fonts;
    if (si === 2 && hasKana)   candidates = ['Noto Sans JP'].concat(sf.fonts);
    if (si === 2 && hasHangul) candidates = ['Noto Sans KR'].concat(sf.fonts);
    var fam = firstAvailable(candidates);
    if (!fam) continue;
    var i = 0;
    while (i < text.length) {
      if (!sf.re.test(text.charAt(i))) { i++; continue; }
      var start = i;
      while (i < text.length && (sf.re.test(text.charAt(i)) || /[\s\d.,!?:;、。・ー]/.test(text.charAt(i)))) i++;
      try {
        var cur = t.getRangeFontName(start, start + 1);
        if (cur !== figma.mixed && cur.family.toLowerCase().indexOf('noto') === 0) continue;
        var w = cur !== figma.mixed ? parseStyleName(cur.style) : { weight: 400, italic: false };
        var fn = { family: fam, style: pickStyle(fam, w.weight, false) };
        await figma.loadFontAsync(fn);
        t.setRangeFontName(start, i, fn);
      } catch (e) {}
    }
  }
}

// Per-import memo of ensureFont results and of fonts that failed to load
// (reset with _fontSubstitutions at each import).
var _ensureMemo = {};
var _fontFailed = {};

async function ensureFont(family, weight, fontStyle, stack) {
  var memoKey = (family || '') + '\x01' + weight + '\x01' + (fontStyle || '') + '\x01' + (stack ? stack.join(',') : '');
  if (_ensureMemo[memoKey]) return _ensureMemo[memoKey];
  var res = await ensureFontUncached(family, weight, fontStyle, stack);
  _ensureMemo[memoKey] = res;
  return res;
}

async function ensureFontUncached(family, weight, fontStyle, stack) {
  var resolved = resolveFontName(family, weight, fontStyle, stack);
  var resolvedStyle = resolveStyle(family || 'Inter', weight, fontStyle);

  var candidates = [
    [resolved.family,   resolved.style],
    [family || 'Inter', resolvedStyle],
    [resolved.family,   'Regular'],
    ['Inter',           resolvedStyle],
    ['Inter',           'Regular'],
  ];

  for (var i = 0; i < candidates.length; i++) {
    var fam = candidates[i][0];
    var sty = candidates[i][1];
    var key = fam + '\x00' + sty;
    if (_fontCache[key]) return { family: fam, style: sty };
    if (_fontFailed[key]) continue;
    try {
      await figma.loadFontAsync({ family: fam, style: sty });
      _fontCache[key] = true;
      return { family: fam, style: sty };
    } catch (e) { _fontFailed[key] = true; /* try next candidate */ }
  }

  return { family: 'Inter', style: 'Regular' };
}

/**
 * Walks the IR tree and collects every (family, weight, fontStyle) triple.
 * Used by the pre-scan so all fonts are loaded before any text node is created.
 * @param {object} node - IR node
 * @param {object} seen - accumulator (key → descriptor)
 */
function collectFontsFromIR(node, seen) {
  if (!node) return;

  // Current IR format: type 'rich_text' with ranges array.
  if (node.type === 'rich_text' && node.ranges) {
    for (var i = 0; i < node.ranges.length; i++) {
      var st = node.ranges[i].styles || {};
      var key = (st.fontStack ? st.fontStack.join(',') : (st.fontFamily || 'Inter')) + '\x01'
              + (st.fontWeight || 400)     + '\x01'
              + (st.fontStyle  || 'normal');
      if (!seen[key]) {
        seen[key] = {
          family:    st.fontFamily,
          weight:    st.fontWeight,
          fontStyle: st.fontStyle,
          stack:     st.fontStack,
        };
      }
    }
  }

  // Legacy IR format: type 'text' with segments array.
  if (node.type === 'text' && node.segments) {
    for (var j = 0; j < node.segments.length; j++) {
      var seg = node.segments[j];
      var sst = seg.styles || {};
      var skey = (sst.fontFamily || 'Inter') + '\x01'
               + (sst.fontWeight || 400)     + '\x01'
               + (sst.fontStyle  || 'normal');
      if (!seen[skey]) {
        seen[skey] = {
          family:    sst.fontFamily,
          weight:    sst.fontWeight,
          fontStyle: sst.fontStyle,
        };
      }
    }
  }

  var children = node.children || [];
  for (var k = 0; k < children.length; k++) {
    collectFontsFromIR(children[k], seen);
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 5 — VISUAL APPLIERS
//
// Each function mutates a Figma node to apply one category of visual styling:
// fills, strokes, corners, effects, rotation, opacity. All are idempotent and
// safely no-op when the IR input is missing.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Applies 1 to 4 corner radii. Uses the uniform fast-path when all corners match.
 * @param {SceneNode} node
 * @param {{tl:number,tr:number,br:number,bl:number}|null} r
 */
function applyBorderRadius(node, r) {
  if (!r) return;
  var tl = safeNumber(r.tl, 0);
  var tr = safeNumber(r.tr, 0);
  var br = safeNumber(r.br, 0);
  var bl = safeNumber(r.bl, 0);

  if (tl === tr && tr === br && br === bl) {
    try { node.cornerRadius = tl; } catch (e) {}
  } else {
    try { node.topLeftRadius     = tl; } catch (e) {}
    try { node.topRightRadius    = tr; } catch (e) {}
    try { node.bottomRightRadius = br; } catch (e) {}
    try { node.bottomLeftRadius  = bl; } catch (e) {}
  }
}

/**
 * Applies per-side borders as Figma strokes.
 * Strategy:
 *   1. Uniform fast-path when all sides have equal non-zero width → strokeWeight.
 *   2. Directional path → strokeTopWeight / strokeRightWeight / etc.
 *      (Rectangles only support uniform strokes → fallback to max width.)
 *   3. Color is taken from the first non-null side (Figma supports one stroke color).
 * @param {SceneNode} node
 * @param {object|null} border - {top, right, bottom, left} each {width, color}|null
 */
// outline is { width, color } | null | undefined.
// Figma has a single strokeAlign per node, so border (INSIDE) and outline
// (OUTSIDE) cannot coexist. Border wins when both are present.
function applyStrokes(node, border, outline) {
  var t = border && border.top    ? safeNumber(border.top.width,    0) : 0;
  var r = border && border.right  ? safeNumber(border.right.width,  0) : 0;
  var b = border && border.bottom ? safeNumber(border.bottom.width, 0) : 0;
  var l = border && border.left   ? safeNumber(border.left.width,   0) : 0;
  var hasBorder = t > 0 || r > 0 || b > 0 || l > 0;

  if (hasBorder) {
    var firstSide = border.top || border.right || border.bottom || border.left;
    // toPaint returns null for malformed colors (bad hex, unknown named color,
    // etc.). Assigning [null] to node.strokes throws and leaves the node's
    // previous strokes in place — clear them instead so the border is simply
    // omitted, matching how the browser renders an invalid border-color.
    var strokePaint = toPaint(firstSide.color);
    if (!strokePaint) { try { node.strokes = []; } catch (e) {} return; }
    try {
      node.strokes     = [strokePaint];
      node.strokeAlign = 'INSIDE';
    } catch (e) { return; }

    // border-style dashed/dotted → dash pattern (Figma has one per node).
    var dw = Math.max(t, r, b, l);
    if (firstSide.style === 'dashed') {
      try { node.dashPattern = [3 * dw, 2 * dw]; } catch (e) {}
    } else if (firstSide.style === 'dotted') {
      try { node.dashPattern = [dw, dw]; node.strokeCap = 'ROUND'; } catch (e) {}
    }

    var isUniform = t > 0 && t === r && r === b && b === l;
    if (isUniform) {
      try { node.strokeWeight = t; } catch (e) {}
      return;
    }

    // Directional strokes (Frames only). Fallback to max weight for Rectangles.
    try {
      node.strokeTopWeight    = t;
      node.strokeRightWeight  = r;
      node.strokeBottomWeight = b;
      node.strokeLeftWeight   = l;
    } catch (e) {
      try { node.strokeWeight = Math.max(t, r, b, l); } catch (e2) {}
    }
    return;
  }

  // No border — fall back to outline as stroke OUTSIDE.
  if (outline) {
    var outlinePaint = toPaint(outline.color);
    if (outlinePaint) {
      try {
        node.strokes     = [outlinePaint];
        node.strokeAlign = 'OUTSIDE';
        node.strokeWeight = Math.max(MIN_SIZE, safeNumber(outline.width, 1));
      } catch (e) {}
      return;
    }
  }

  try { node.strokes = []; } catch (e) {}
}

/**
 * Builds a Figma effect object from an IR shadow descriptor.
 * @param {object} shadow - { type, x, y, blur, spread, color }
 * @returns {object|null}
 */
function shadowToEffect(shadow) {
  if (!shadow || !shadow.color) return null;
  return {
    type:   shadow.type === 'INNER_SHADOW' ? 'INNER_SHADOW' : 'DROP_SHADOW',
    color: {
      r: unit01(shadow.color.r, 0),
      g: unit01(shadow.color.g, 0),
      b: unit01(shadow.color.b, 0),
      a: unit01(shadow.color.a, 1),
    },
    offset:    { x: safeNumber(shadow.x, 0), y: safeNumber(shadow.y, 0) },
    radius:    Math.max(0, safeNumber(shadow.blur,   0)),
    spread:    safeNumber(shadow.spread, 0),
    visible:   true,
    blendMode: 'NORMAL',
  };
}

/**
 * Applies shadows and blur effects.
 * Accepts both legacy single-shadow IR (`styles.shadow`) and new multi-shadow IR
 * (`styles.shadows: [...]`). Also accepts `styles.layerBlur` and
 * `styles.backgroundBlur` from backdrop-filter / filter:blur.
 * `styles.filterShadows` carries drop-shadow() from CSS filter property.
 * @param {SceneNode} node
 * @param {object} styles
 */
function applyEffects(node, styles) {
  if (!styles) return;
  var effects = [];

  // Multiple shadows (new format).
  if (Array.isArray(styles.shadows)) {
    for (var i = 0; i < styles.shadows.length; i++) {
      var fx = shadowToEffect(styles.shadows[i]);
      if (fx) effects.push(fx);
    }
  }

  // Legacy single-shadow format — only when the new array format is absent.
  // extractFrameStyles sets shadow = shadows[0], so processing both would
  // duplicate the first shadow in the Figma effects list.
  if (!Array.isArray(styles.shadows) && styles.shadow) {
    var fx0 = shadowToEffect(styles.shadow);
    if (fx0) effects.push(fx0);
  }

  // FILTER FIX: filter:drop-shadow() — shape-aware shadows that follow the
  // element's alpha channel (e.g. for transparent PNGs and SVG icons).
  // Stored separately from box-shadow because they come from css filter:.
  if (Array.isArray(styles.filterShadows)) {
    for (var fi = 0; fi < styles.filterShadows.length; fi++) {
      var ffx = shadowToEffect(styles.filterShadows[fi]);
      if (ffx) effects.push(ffx);
    }
  }

  // filter: blur(Npx) → LAYER_BLUR.
  if (styles.layerBlur > 0) {
    effects.push({
      type:      'LAYER_BLUR',
      radius:    safeNumber(styles.layerBlur, 0),
      visible:   true,
    });
  }

  // backdrop-filter: blur(Npx) → BACKGROUND_BLUR.
  if (styles.backgroundBlur > 0) {
    effects.push({
      type:      'BACKGROUND_BLUR',
      radius:    safeNumber(styles.backgroundBlur, 0),
      visible:   true,
    });
  }

  if (effects.length) {
    try { node.effects = effects; } catch (e) {}
  }
}

/**
 * Builds a Figma GradientPaint from an IR gradient descriptor.
 *
 * Linear transform derivation:
 *   Figma's default gradient runs left→right (CSS "to right" = 90°).
 *   Required rotation for CSS angle θ is φ = (θ - 90)°.
 *   Matrix rotates around the centre (0.5, 0.5):
 *     [[cos φ, -sin φ,  0.5*(1 - cos φ + sin φ)],
 *      [sin φ,  cos φ,  0.5*(1 - sin φ - cos φ)]]
 * @param {number} angleDeg
 * @returns {number[][]}
 */
function angleToGradientTransform(angleDeg) {
  var phi = (angleDeg - 90) * Math.PI / 180;
  var c = Math.cos(phi), s = Math.sin(phi);
  return [
    [c, -s, 0.5 * (1 - c + s)],
    [s,  c, 0.5 * (1 - s - c)],
  ];
}

/**
 * IR gradient → Figma GradientPaint.
 * Supports 'linear' (GRADIENT_LINEAR), 'radial' (GRADIENT_RADIAL) and
 * 'conic' (GRADIENT_ANGULAR).
 * @param {object} gradient - { kind, angle, stops }
 * @returns {object|null}
 */
function gradientToFill(gradient) {
  if (!gradient || !gradient.stops || gradient.stops.length < 2) return null;

  // Filter stops with missing/null color before mapping to prevent TypeError
  // when stop.color is undefined (malformed IR or forward-compat guard).
  var validStops = gradient.stops.filter(function (s) { return s && s.color; });
  if (validStops.length < 2) return null;

  // Figma rejects stop positions outside [0, 1] (CSS allows "red -20%",
  // "blue 150%") and with them the node's whole fills array. Clamping keeps
  // the colours at the edges, which is what the visible part shows.
  var lastPos = 0;
  var stops = validStops.map(function (stop, i) {
    var c = stop.color;
    var pos = unit01(stop.position, validStops.length > 1 ? i / (validStops.length - 1) : 0);
    if (pos < lastPos) pos = lastPos;  // CSS clamps a stop to the previous one
    lastPos = pos;
    return {
      position: pos,
      color: {
        r: unit01(c.r, 0),
        g: unit01(c.g, 0),
        b: unit01(c.b, 0),
        a: unit01(c.a, 1),
      },
    };
  });

  if (gradient.kind === 'radial') {
    // Radial: encode center position and radius from the parsed IR.
    // Figma's gradientTransform maps gradient space → node unit space (0..1):
    //   [[rx, 0, cx], [0, ry, cy]]
    // cx/cy = center in node units (0=left/top, 1=right/bottom).
    // rx/ry = semi-axis lengths in node units (e.g. 0.65 = 65% of the side).
    // Defaults to a centered circle covering half the element when not provided
    // (matches CSS `radial-gradient(circle at center, ...)` behaviour).
    var cx = safeNumber(gradient.cx, 0.5);
    var cy = safeNumber(gradient.cy, 0.5);
    var rx = safeNumber(gradient.rx, 0.5);
    var ry = safeNumber(gradient.ry, 0.5);
    // Guard: degenerate radii cause invisible gradients in Figma.
    rx = Math.max(0.01, rx);
    ry = Math.max(0.01, ry);
    return {
      type: 'GRADIENT_RADIAL',
      gradientTransform: [[rx, 0, cx], [0, ry, cy]],
      gradientStops:     stops,
    };
  }

  if (gradient.kind === 'conic') {
    // Node space → gradient space: move the CSS centre to (0.5, 0.5) and turn
    // so CSS 0deg (12 o'clock, clockwise) lands on Figma's start (3 o'clock).
    // shortcut: angles are in node units, so a non-square box skews them slightly.
    var a = (90 - safeNumber(gradient.from, 0)) * Math.PI / 180;
    var co = Math.cos(a), si = Math.sin(a);
    var ccx = safeNumber(gradient.cx, 0.5), ccy = safeNumber(gradient.cy, 0.5);
    return {
      type: 'GRADIENT_ANGULAR',
      gradientTransform: [[co, -si, 0.5 - (co * ccx - si * ccy)], [si, co, 0.5 - (si * ccx + co * ccy)]],
      gradientStops:     stops,
    };
  }

  // Linear (default).
  return {
    type: 'GRADIENT_LINEAR',
    gradientTransform: angleToGradientTransform(safeNumber(gradient.angle, 180)),
    gradientStops:     stops,
  };
}

/**
 * Applies fills in layered order (bottom → top):
 *   1. Solid background color (bottom layer)
 *   2. All gradients (linear/radial from CSS background-image layers)
 *   3. All fetched raster images (from background-image url() layers)
 *
 * CSS background layers are composited bottom-to-top. In CSS, the FIRST listed
 * layer is on TOP. In Figma, fills are also ordered bottom-to-top in the array.
 * We reverse the CSS order so the visual result matches.
 * @param {SceneNode} node
 * @param {object} styles
 */
function applyFills(node, styles) {
  var fills = [];
  var scaleMode = styles.bgScaleMode || 'FILL';

  // Layer 0: solid background color (always bottom, under all CSS layers)
  if (styles.background) {
    var solid = toPaint(styles.background);
    if (solid) fills.push(solid);
  }

  // CSS background layers in unified order (new IR format).
  // CSS index 0 = topmost layer. Figma fills: last element = topmost.
  // Iterate from last CSS layer (bottom) to first (top) so each push lands on top.
  var bgLayers = styles.backgroundLayers;
  var imgSources = []; // one entry per IMAGE paint pushed, in fills order
  if (bgLayers && bgLayers.length > 0) {
    for (var li = bgLayers.length - 1; li >= 0; li--) {
      var layer = bgLayers[li];
      var paintsBefore = fills.length;
      if (layer.type === 'gradient') {
        var gf = gradientToFill(layer.data);
        if (gf) fills.push(gf);
      } else if (layer.type === 'image') {
        if (layer.imageHash) {
          fills.push({ type: 'IMAGE', imageHash: layer.imageHash, scaleMode: scaleMode });
        } else if (layer._imageRef && _imageMapSession[layer._imageRef]) {
          fills.push({ type: 'IMAGE', imageHash: _imageMapSession[layer._imageRef], scaleMode: scaleMode });
        } else if (layer.bytes && layer.bytes.length) {
          try {
            var img = figma.createImage(layer.bytes);
            fills.push({ type: 'IMAGE', imageHash: img.hash, scaleMode: scaleMode });
          } catch (e) {}
        }
        if (fills.length > paintsBefore) imgSources.push({ src: layer.url || null, hiResSrc: layer.hiResUrl || null });
      }
    }
  } else {
    // Backward compat: old IR without backgroundLayers (separate arrays).
    // Gradient first (CSS: first = top), then image — order was incorrect but kept
    // for compat with older ui.html versions that don't emit backgroundLayers.
    var gradients = styles.gradients || [];
    if (gradients.length > 0) {
      for (var gi = gradients.length - 1; gi >= 0; gi--) {
        var gf2 = gradientToFill(gradients[gi]);
        if (gf2) fills.push(gf2);
      }
    } else if (styles.gradient) {
      var gf3 = gradientToFill(styles.gradient);
      if (gf3) fills.push(gf3);
    }

    var bgBytesArray = styles.bgImageBytesArray;
    if (bgBytesArray && bgBytesArray.length > 0) {
      for (var bi = bgBytesArray.length - 1; bi >= 0; bi--) {
        if (bgBytesArray[bi] && bgBytesArray[bi].length) {
          try {
            var img2 = figma.createImage(bgBytesArray[bi]);
            fills.push({ type: 'IMAGE', imageHash: img2.hash, scaleMode: scaleMode });
          } catch (e) {}
        }
      }
    } else if (styles._bgImageRef && _imageMapSession[styles._bgImageRef]) {
      fills.push({ type: 'IMAGE', imageHash: _imageMapSession[styles._bgImageRef], scaleMode: scaleMode });
    } else if (styles.bgImageBytes && styles.bgImageBytes.length) {
      try {
        var img3 = figma.createImage(styles.bgImageBytes);
        fills.push({ type: 'IMAGE', imageHash: img3.hash, scaleMode: scaleMode });
      } catch (e) {}
    }
  }

  setFillsSafe(node, fills);
  if (imgSources.length) tagImageSource(node, imgSources, scaleMode);
}

/**
 * Applies 2D transform (rotation + scale) from CSS matrix().
 * Figma's rotation axis is opposite to the web — negate the CSS angle.
 * Scale is undone via resize() because getBoundingClientRect already returns
 * the visually-scaled dimensions; Figma needs the pre-scale size.
 * @param {SceneNode} node
 * @param {{rotation:number, scaleX:number, scaleY:number}|null} t
 */
function applyTransform(node, t) {
  if (!t) return;
  try { node.rotation = -safeNumber(t.rotation, 0); } catch (e) {}
  var sx = safeNumber(t.scaleX, 1);
  var sy = safeNumber(t.scaleY, 1);
  // scale(0) (collapsed animation state) can't be undone: keep the measured size.
  if ((Math.abs(sx - 1) > 0.01 || Math.abs(sy - 1) > 0.01) && Math.abs(sx) > 0.01 && Math.abs(sy) > 0.01) {
    try { node.resize(node.width / sx, node.height / sy); } catch (e) {}
  }
}

/**
 * Applies opacity only when less than fully opaque (saves API calls).
 * @param {SceneNode} node
 * @param {number|undefined} opacity
 */
function applyOpacity(node, opacity) {
  if (opacity === undefined) return;
  var op = safeNumber(opacity, 1);
  if (op < 0.999) {
    try { node.opacity = op; } catch (e) {}
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 6 — LAYOUT & SIZING
//
// Translates CSS flexbox properties (from the IR) into Figma Auto Layout.
// Handles three sizing modes per axis: FIXED, HUG, FILL.
//
// Critical sequence for Figma Auto Layout:
//   1. Set layoutMode ('HORIZONTAL' / 'VERTICAL') on the parent frame.
//   2. Set padding, itemSpacing, alignment on the parent.
//   3. Set parent sizing modes (primaryAxisSizingMode / counterAxisSizingMode).
//   4. For each child:
//      4a. createNode + apply style
//      4b. appendChild to parent
//      4c. ONLY NOW set child layoutAlign / layoutGrow / layoutSizingH/V
//      (these throw if the child isn't inside an Auto Layout parent yet)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Reads a parent Figma node's sizing mode and returns true if setting FILL on
 * the given axis would be illegal (Figma silently errors when a child is FILL
 * on an axis whose parent is HUG / AUTO).
 * @param {FrameNode} parentNode
 * @param {'H'|'V'} axis
 * @returns {boolean}
 */
function parentIsHug(parentNode, axis) {
  if (!parentNode) return false;
  var isHorizParent = parentNode.layoutMode === 'HORIZONTAL';
  var primaryIsHug  = parentNode.primaryAxisSizingMode === 'AUTO';
  var counterIsHug  = parentNode.counterAxisSizingMode === 'AUTO';
  if (axis === 'H') return isHorizParent ? primaryIsHug : counterIsHug;
  return isHorizParent ? counterIsHug : primaryIsHug;
}

/**
 * Applies sizing to a child AFTER it's been appended to a flex parent.
 * Handles all the FILL/HUG/FIXED/layoutAlign/layoutGrow decisions.
 *
 * Main-axis rules:
 *   flex-grow > 0         → FILL + layoutGrow = flex-grow (fills remaining space)
 *   flex-grow = 0 (frame) → HUG (content-sized)
 *   flex-grow = 0 (leaf)  → FIXED at bbox dimension
 *
 * Cross-axis rules:
 *   align-self:stretch (or geometric match) → FILL + layoutAlign:STRETCH
 *   explicit alignment                      → FIXED + layoutAlign:MIN/MAX/CENTER
 *
 * HUG/FILL guard (HF3): never set FILL on a child when the parent is HUG on
 * that same axis — Figma raises a contradiction error that breaks the layout.
 *
 * @param {SceneNode} childNode
 * @param {object} childIR
 * @param {object} parentLayout - IR layout { direction, align, padding, ... }
 * @param {FrameNode} parentNode
 * @param {object} parentIR
 */
function applyFlexChildSizing(childNode, childIR, parentLayout, parentNode, parentIR) {
  var fl    = childIR._flex || {};
  var isRow = parentLayout.direction === 'row';
  var pad   = parentLayout.padding || [0, 0, 0, 0];

  // ── Resolve the effective cross-axis alignment ────────────────────────────
  var effectiveAlign = fl.alignSelf;
  if (!effectiveAlign || effectiveAlign === 'auto' || effectiveAlign === 'normal') {
    effectiveAlign = parentLayout.align || 'stretch';
  }
  var crossShouldFill = (effectiveAlign === 'stretch');
  // Geometric stretch fallback removed: detectGeometricStretch in ui.html now
  // reads align-items directly from CSS, so stretch intent is already encoded
  // in fl.alignSelf before reaching this point. A secondary geometry check
  // here caused false positives on shrink-wrap containers (e.g. a flex-column
  // whose width equals its widest child → child incorrectly promoted to FILL).

  // ── Table cells: fixed main axis, guarded FILL cross axis ─────────────────
  if (fl._isTableCell) {
    applyTableCellSizing(childNode, isRow, parentNode);
    return;
  }

  // ── Text nodes: sizing is owned by buildRichText ──────────────────────────
  if (childIR.type === 'rich_text' || childIR.type === 'text') {
    applyTextChildSizing(childNode, childIR, fl, isRow, parentNode, crossShouldFill, effectiveAlign);
    return;
  }

  // ── Frames, rects, svgs, imgs on main axis ─────────────────────────────────
  var isFlexFrame = childIR.type === 'frame'
    && childIR.layout && childIR.layout.layout === 'flex'
    && !childIR.isRoot;

  // Grid items: size is owned by the track (from CSS grid parent).
  // The child's measured rect already reflects the cell size — never HUG
  // or FILL, just lock at that width/height on both axes.
  if (fl._gridItem) {
    setSizingH(childNode, 'FIXED');
    setSizingV(childNode, 'FIXED');
    try { childNode.layoutGrow  = 0; } catch (e) {}
    try { childNode.layoutAlign = 'INHERIT'; } catch (e) {}
    return;
  }

  if (fl.flexGrow > 0) {
    if (isRow) {
      if (!parentIsHug(parentNode, 'H')) setSizingH(childNode, 'FILL');
      else                               setSizingH(childNode, 'FIXED');
    } else {
      if (!parentIsHug(parentNode, 'V')) setSizingV(childNode, 'FILL');
      else                               setSizingV(childNode, 'FIXED');
    }
    try { childNode.layoutGrow = growValue(fl.flexGrow); } catch (e) {}
  } else {
    if (isFlexFrame) {
      // Default: HUG to content. Exception: when the child's DOM rect has
      // extra CSS-enforced space on the main axis (explicit height, grid
      // stretch, min-height), preserve FIXED so the frame doesn't collapse.
      // Examples: state-btn with height:40px, fw-item stretched by grid row.
      if (hasExtraMainSize(childIR, isRow)) {
        isRow ? setSizingH(childNode, 'FIXED') : setSizingV(childNode, 'FIXED');
      } else {
        isRow ? setSizingH(childNode, 'HUG') : setSizingV(childNode, 'HUG');
      }
    } else {
      isRow ? setSizingH(childNode, 'FIXED') : setSizingV(childNode, 'FIXED');
    }
    try { childNode.layoutGrow = 0; } catch (e) {}
  }

  // ── Cross axis ─────────────────────────────────────────────────────────────
  if (crossShouldFill) {
    if (isRow) {
      if (!parentIsHug(parentNode, 'V')) setSizingV(childNode, 'FILL');
      else                               setSizingV(childNode, 'FIXED');
    } else {
      if (!parentIsHug(parentNode, 'H')) setSizingH(childNode, 'FILL');
      else                               setSizingH(childNode, 'FIXED');
    }
    try { childNode.layoutAlign = 'STRETCH'; } catch (e) {}
  } else {
    isRow ? setSizingV(childNode, 'FIXED') : setSizingH(childNode, 'FIXED');
    try { childNode.layoutAlign = 'INHERIT'; } catch (e) {}
  }
}

/**
 * Table-cell sizing: FIXED on main axis (exact column width from DOM),
 * FILL on cross axis (stretch to row height).
 * @private
 */
function applyTableCellSizing(childNode, isRow, parentNode) {
  isRow ? setSizingH(childNode, 'FIXED') : setSizingV(childNode, 'FIXED');
  try { childNode.layoutGrow = 0; } catch (e) {}

  if (isRow) {
    if (!parentIsHug(parentNode, 'V')) setSizingV(childNode, 'FILL');
    else                               setSizingV(childNode, 'FIXED');
  } else {
    if (!parentIsHug(parentNode, 'H')) setSizingH(childNode, 'FILL');
    else                               setSizingH(childNode, 'FIXED');
  }
  try { childNode.layoutAlign = 'STRETCH'; } catch (e) {}
}

/**
 * Text child sizing — text nodes have unique rules because textAutoResize
 * owns their width/height. Never apply FILL V to text in a row parent (would
 * conflict with textAutoResize = HEIGHT and re-wrap single-line labels).
 * @private
 */
function applyTextChildSizing(childNode, childIR, fl, isRow, parentNode, crossShouldFill, effectiveAlign) {
  // autoWidth text (or single-line text set to WIDTH_AND_HEIGHT): natural width
  // computed by Figma from the loaded font. Never override with FILL — setting
  // FILL on a WIDTH_AND_HEIGHT text node constrains it to the parent frame width
  // and causes wrapping when the parent was sized to the browser-rendered content
  // width (common in flex-column containers whose width = max child content width).
  if (childIR.autoWidth || childNode.textAutoResize === 'WIDTH_AND_HEIGHT') {
    try { childNode.layoutGrow = 0; } catch (e) {}
    // Never STRETCH: it fixes the width to the browser-measured parent and the
    // substitute font (often wider) then wraps mid-word ("Produt/os").
    try { childNode.layoutAlign = 'INHERIT'; } catch (e) {}
    return;
  }

  // Normal text: FIXED width + HEIGHT auto (set by buildRichText).
  if (fl.flexGrow > 0) {
    if (isRow) {
      if (!parentIsHug(parentNode, 'H')) setSizingH(childNode, 'FILL');
      else                               setSizingH(childNode, 'FIXED');
    } else {
      if (!parentIsHug(parentNode, 'V')) setSizingV(childNode, 'FILL');
      else                               setSizingV(childNode, 'FIXED');
    }
    try { childNode.layoutGrow = growValue(fl.flexGrow); } catch (e) {}
  } else {
    try { childNode.layoutGrow = 0; } catch (e) {}
  }

  if (crossShouldFill) {
    if (!isRow) {
      // Column parent: widen text to fill container width.
      if (!parentIsHug(parentNode, 'H')) setSizingH(childNode, 'FILL');
      else                               setSizingH(childNode, 'FIXED');
      try { childNode.layoutAlign = 'STRETCH'; } catch (e) {}
    } else {
      // Row parent: text keeps its natural height; alignment follows the declared value.
      try { childNode.layoutAlign = 'INHERIT'; } catch (e) {}
    }
  } else {
    try { childNode.layoutAlign = 'INHERIT'; } catch (e) {}
  }
}

/**
 * Applies min/max width/height constraints to an Auto Layout frame.
 * Sentinel values (0 min, 1e9 max) are skipped so Figma uses its defaults.
 * @param {FrameNode} frame
 * @param {object} layout
 */
function applyMinMaxConstraints(frame, layout) {
  if (layout.minWidth  > 0)                          try { frame.minWidth  = layout.minWidth;  } catch (e) {}
  if (layout.maxWidth  < MAX_CONSTRAINT_SENTINEL)    try { frame.maxWidth  = layout.maxWidth;  } catch (e) {}
  if (layout.minHeight > 0)                          try { frame.minHeight = layout.minHeight; } catch (e) {}
  if (layout.maxHeight < MAX_CONSTRAINT_SENTINEL)    try { frame.maxHeight = layout.maxHeight; } catch (e) {}
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 7 — NODE BUILDERS
//
// One builder per IR type. Each:
//   - creates the appropriate Figma node
//   - applies all visual + layout styling
//   - returns the node WITHOUT appending to a parent (caller's responsibility)
//   - never throws on malformed input — returns null instead
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Rich text builder. Consumes the IR produced by ui.html's buildRichText:
 *   ir.fullText — complete trimmed string
 *   ir.ranges   — [{ start, end, styles }] with pre-clamped indices
 *
 * Gold Sequence (order matters — breaking this causes squashed/re-wrapped text):
 *   1. loadFontAsync          (ensureFont, pre-loop)
 *   2. createText
 *   3. t.characters = text
 *   4. setRange* per range
 *   5. Horizontal sizing (FIXED width or WIDTH_AND_HEIGHT for autoWidth)
 *   6. textAutoResize = HEIGHT
 * @param {object} ir
 * @returns {Promise<TextNode|null>}
 */
async function buildRichText(ir) {
  var fullText = ir.fullText || '';
  var ranges   = ir.ranges   || [];
  if (!fullText.trim()) return null;

  // Pre-load every font referenced in this node's ranges.
  for (var pi = 0; pi < ranges.length; pi++) {
    var ps = ranges[pi].styles || {};
    await ensureFont(ps.fontFamily, ps.fontWeight, ps.fontStyle, ps.fontStack);
  }

  var t  = figma.createText();
  t.name = ir.name || fullText.substring(0, 30) + (fullText.length > 30 ? '…' : '');

  // Base style = first range — must be applied before characters are written.
  var base     = ranges.length ? (ranges[0].styles || {}) : {};
  var baseFont = await ensureFont(base.fontFamily, base.fontWeight, base.fontStyle, base.fontStack);
  t.fontName   = baseFont;
  t.fontSize   = Math.max(1, safeNumber(base.fontSize, 14));
  // Default to black (browser's initial text color) when no color is resolvable.
  // The old default of white was wrong for any light-background design.
  t.fills      = base.color ? asFills(base.color) : [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 }, opacity: 1 }];

  if (base.lineHeight && base.lineHeight.unit)  t.lineHeight    = base.lineHeight;
  if (base.letterSpacing)                       t.letterSpacing = base.letterSpacing;
  if (base.textAlign) {
    try { t.textAlignHorizontal = TEXT_ALIGN_MAP[base.textAlign] || 'LEFT'; } catch (e) {}
  }

  // Step 3: inject characters. MUST precede resize() or Figma will wrap
  // against stale/empty content (squashed-text symptom).
  t.characters = fullText;
  var len = fullText.length;

  // Step 4: per-range style overrides. Guard clamp all indices.
  for (var ri = 0; ri < ranges.length; ri++) {
    var range = ranges[ri];
    var s = Math.max(0, Math.min(range.start || 0, len));
    var e = Math.max(s,  Math.min(range.end   || 0, len));
    if (s >= e) continue;

    var st   = range.styles || {};
    var font = await ensureFont(st.fontFamily, st.fontWeight, st.fontStyle, st.fontStack);

    try { t.setRangeFontName(s, e, font); }                                    catch (err) {}
    try { t.setRangeFontSize(s, e, Math.max(1, safeNumber(st.fontSize, 14))); }catch (err) {}
    // BG-CLIP FIX: gradient-text (background-clip:text) takes priority over
    // solid color. gradientFill is set by ui.html when it detects the pattern;
    // st.color is null in that case so the else branch is safely skipped.
    if (st.gradientFill) {
      var gp = gradientToFill(st.gradientFill);
      if (gp) try { t.setRangeFills(s, e, [gp]); }                            catch (err) {}
    } else if (st.color) {
      try { t.setRangeFills(s, e, asFills(st.color)); }                        catch (err) {}
    }
    if (st.lineHeight && st.lineHeight.unit)
      try { t.setRangeLineHeight(s, e, st.lineHeight); }                       catch (err) {}
    if (st.letterSpacing)
      try { t.setRangeLetterSpacing(s, e, st.letterSpacing); }                 catch (err) {}
    if (st.textTransform) {
      try { t.setRangeTextCase(s, e, TEXT_CASE_MAP[st.textTransform] || 'ORIGINAL'); } catch (err) {}
    }
    if (st.textDecoration) {
      var TD = { underline: 'UNDERLINE', 'line-through': 'STRIKETHROUGH', none: 'NONE' };
      try { t.setRangeTextDecoration(s, e, TD[st.textDecoration] || 'NONE'); } catch (err) {}
    }
    // "Add hyperlinks" option: <a href> ancestors become text hyperlinks.
    if (range.href && _session && _session.options && _session.options.hyperlinks) {
      try { t.setRangeHyperlink(s, e, { type: 'URL', value: range.href }); } catch (err) {}
    }
  }

  // Simple <ul>/<ol> → native Figma list (one paragraph per item).
  if (ir.listType) {
    try { t.setRangeListOptions(0, len, { type: ir.listType }); } catch (err) {}
  }

  // Non-Latin scripts (CJK, Arabic, Hebrew, Thai, Indic) → Noto per script.
  await applyScriptFallbacks(t);

  // Step 5 + 6: horizontal sizing + textAutoResize.
  // Read base font size from IR (not t.fontSize — which returns figma.mixed
  // after setRangeFontSize was called with mixed values, causing Symbol arithmetic errors).
  // T2 FIX: Use newline presence + lineHeight (now in PIXELS from T1 fix)
  // as primary signal instead of fragile fontSize*1.6 threshold.
  // Buttons with line-height:40px and font-size:14px were misclassified as multi-line.
  var baseFontSize = Math.max(1, safeNumber(base.fontSize, 14));
  var lineHeightPx = (base.lineHeight && base.lineHeight.unit === 'PIXELS')
    ? safeNumber(base.lineHeight.value, baseFontSize * 1.2)
    : baseFontSize * 1.2;
  var hasNewlines   = ir.fullText.indexOf('\n') !== -1;
  // T2 FIX (updated): threshold tightened to 1.1× lineHeight (was 1.3×).
  // 1.3× caused false negatives when line-height > 1.3× fontSize (e.g.
  // line-height:1.8 body text) — a single-line element measured taller than
  // the threshold and was incorrectly treated as multi-line.
  var isSingleLine  = !ir.autoWidth && !hasNewlines && (ir.singleLine || ir.height <= lineHeightPx * 1.1);

  if (ir.autoWidth || isSingleLine) {
    // Let Figma compute natural width from the loaded font.
    t.textAutoResize = 'WIDTH_AND_HEIGHT';
  } else {
    // T3 FIX: Scale metric buffer by fontSize — the HarfBuzz/Skia vs
    // FreeType/DirectWrite delta grows with point size. Empirical calibration:
    //   ≤14px  system/UI fonts       → ~4% delta
    //   15–24px body / subheading    → ~7% delta
    //   25–48px display / heading    → ~10% delta
    //   >48px  hero / large display  → ~14% delta
    var bufferRatio = baseFontSize <= 14 ? 0.04
                    : baseFontSize <= 24 ? 0.07
                    : baseFontSize <= 48 ? 0.10
                    :                     0.14;
    // Start near the browser width so line breaks match the page; widen in steps
    // (up to the calibrated buffer) only while Figma wraps into more lines than
    // the browser did — a fixed big buffer moved words between lines.
    var maxBuffer = Math.max(2, Math.round(ir.width * bufferRatio));
    var tries = [Math.max(2, Math.round(ir.width * 0.01)), Math.round(maxBuffer / 3), Math.round(maxBuffer * 2 / 3), maxBuffer];
    t.textAutoResize = 'HEIGHT';
    for (var bi = 0; bi < tries.length; bi++) {
      safeResize(t, ir.width + tries[bi], t.height);
      t.textAutoResize = 'HEIGHT';
      if (!(ir.height > 0) || t.height <= ir.height + lineHeightPx * 0.5) break;
    }
  }

  applyOpacity(t, ir.opacity);

  // Truncation (text-overflow: ellipsis, line-clamp).
  if (ir.maxLines > 0) {
    try {
      t.textTruncation = 'ENDING';
      t.maxLines       = ir.maxLines;
    } catch (e) {}
  }

  applyBlendMode(t, ir.mixBlendMode);

  // text-shadow → DROP_SHADOW (CSS text-shadow has no spread).
  if (ir.textShadows && ir.textShadows.length) {
    applyEffects(t, { shadows: ir.textShadows.map(function (sh) { return Object.assign({}, sh, { spread: 0 }); }) });
  }

  return t;
}

/**
 * Legacy text builder — converts segment-based IR to ranges-based IR and
 * delegates to buildRichText. Kept for backward compatibility with older
 * ui.html versions.
 * @param {object} ir
 * @returns {Promise<TextNode|null>}
 */
async function buildText(ir) {
  if (ir.segments && !ir.ranges) {
    var fullText = ir.segments
      .map(function (s) { return s.text || ''; })
      .join('')
      .replace(/\s+$/, '');
    var cursor = 0;
    var ranges = ir.segments.map(function (s) {
      var start = cursor;
      cursor   += (s.text || '').length;
      return { start: start, end: cursor, styles: s.styles };
    }).filter(function (r) { return r.start < r.end; });

    return await buildRichText(Object.assign({}, ir, { fullText: fullText, ranges: ranges }));
  }
  return await buildRichText(ir);
}

/**
 * Decorative rectangle: no children, no text, just fills + strokes + effects.
 * @param {object} ir
 * @returns {RectangleNode}
 */
function buildRect(ir) {
  var r = figma.createRectangle();
  var s = ir.styles || {};
  r.name = ir.name || 'rect';

  applyFills(r, s);
  safeResize(r, ir.width, ir.height);
  applyBorderRadius(r, s.borderRadius);
  applyStrokes(r, s.border, s.outline);
  applyEffects(r, s);
  applyTransform(r, s.cssTransform);
  applyOpacity(r, s.opacity);
  applyBlendMode(r, s.mixBlendMode);

  return r;
}

/**
 * Container frame: flex (Auto Layout) or block (layoutMode NONE).
 * Handles padding, gap, alignment, wrap, min/max, child positioning.
 * @param {object} ir
 * @returns {Promise<FrameNode>}
 */
async function buildFrame(ir) {
  var f      = figma.createFrame();
  var s      = ir.styles  || {};
  var layout = ir.layout  || { layout: 'block', padding: [0, 0, 0, 0] };
  var pad    = layout.padding || [0, 0, 0, 0];

  f.name = ir.name || 'frame';

  // Visual styling BEFORE geometry (some properties are geometry-dependent).
  applyFills(f, s);
  // The browser window clips whatever overflows the page (carousels, off-canvas menus).
  try { f.clipsContent = !!s.overflow || !!ir.isRoot; } catch (e) {}
  applyOpacity(f, s.opacity);
  applyBlendMode(f, s.mixBlendMode);
  applyBorderRadius(f, s.borderRadius);
  applyStrokes(f, s.border, s.outline);
  applyEffects(f, s);
  applyTransform(f, s.cssTransform);

  // Geometry — BEFORE children so Figma knows the container bounds.
  safeResize(f, ir.width, ir.height);

  if (layout.layout === 'flex' && layout.grid && setupGridFrame(f, ir, layout, pad)) {
    await buildGridChildren(f, ir, layout);
  } else if (layout.layout === 'flex') {
    await buildFlexFrame(f, ir, layout, pad);
  } else {
    await buildBlockFrame(f, ir);
  }

  applyScrollFrame(f, ir);
  return f;
}

/**
 * Flex container: Auto Layout with direction, gap, alignment, wrap.
 * @private
 */
async function buildFlexFrame(f, ir, layout, pad) {
  f.layoutMode = layout.direction === 'row' ? 'HORIZONTAL' : 'VERTICAL';

  // Decide sizing mode for this frame.
  configureFlexFrameSizing(f, ir, layout);

  // Padding.
  f.paddingTop    = Math.max(0, Math.round(safeNumber(pad[0], 0)));
  f.paddingRight  = Math.max(0, Math.round(safeNumber(pad[1], 0)));
  f.paddingBottom = Math.max(0, Math.round(safeNumber(pad[2], 0)));
  f.paddingLeft   = Math.max(0, Math.round(safeNumber(pad[3], 0)));

  // Spacing.
  f.itemSpacing = Math.max(0, Math.round(safeNumber(layout.gap, 0)));
  try { f.primaryAxisAlignItems = JUSTIFY_MAP[layout.justify] || 'MIN'; } catch (e) {}
  try { f.counterAxisAlignItems = ALIGN_MAP[layout.align]     || 'MIN'; } catch (e) {}

  // Wrap + cross-axis gap.
  if (layout.wrap) {
    try {
      f.layoutWrap         = 'WRAP';
      f.counterAxisSpacing = Math.max(0, Math.round(safeNumber(layout.gapCross || layout.gap, 0)));
      // Wrapped flex rows in the DOM stack upward (later rows on top). Figma's
      // default stacking is the reverse, so itemReverseZIndex restores DOM order.
      try { f.itemReverseZIndex = true; } catch (e) {}
    } catch (e) {}
  }

  applyMinMaxConstraints(f, layout);

  // Build and attach children with per-child error boundary.
  var children = ir.children || [];
  for (var i = 0; i < children.length; i++) {
    var childIR = children[i];
    var childNode = null;
    try {
      childNode = await buildFigmaNode(childIR);
    } catch (e) {
      console.warn('[easyHTML] Failed to buildFigmaNode for flex child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }
    
    if (!childNode) continue;

    try {
      f.appendChild(childNode);
    } catch (e) {
      console.warn('[easyHTML] Failed to appendChild for flex child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }

    try {
      var fl         = childIR._flex || {};
      var isAbsolute = fl.position === 'absolute' || fl.position === 'fixed';
      var isGridRowSpan = !!fl._gridRowSpan;

      if (isAbsolute || isGridRowSpan) {
        try { childNode.layoutPositioning = 'ABSOLUTE'; } catch (e) {}
        childNode.x = Math.round(safeNumber(childIR.x - ir.x, 0));
        childNode.y = Math.round(safeNumber(childIR.y - ir.y, 0));
      } else {
        applyFlexChildSizing(childNode, childIR, layout, f, ir);
        if (childIR.scroll) lockScrollFrameSize(childNode, childIR);
      }
      registerStickNode(childNode, childIR);
    } catch (e) {
      console.warn('[easyHTML] Failed to apply sizing/position for flex child ' + i + ' in "' + (ir.name || '?') + '":', e);
    }
  }
}

/**
 * CSS grid → native Figma grid auto layout. Returns false (frame reset to
 * NONE) when the API is missing or any write fails, so the caller falls back
 * to the flex+wrap approximation.
 * @private
 */
function setupGridFrame(f, ir, layout, pad) {
  var g = layout.grid;
  if (!('gridRowCount' in f) || !('gridColumnSizes' in f)) return false;
  if (!g.cols.length || !g.rows.length) return false;
  try {
    f.layoutMode = 'GRID';
    setSizingH(f, 'FIXED');
    setSizingV(f, 'FIXED');
    f.paddingTop    = Math.max(0, Math.round(safeNumber(pad[0], 0)));
    f.paddingRight  = Math.max(0, Math.round(safeNumber(pad[1], 0)));
    f.paddingBottom = Math.max(0, Math.round(safeNumber(pad[2], 0)));
    f.paddingLeft   = Math.max(0, Math.round(safeNumber(pad[3], 0)));
    f.gridRowCount    = g.rows.length;
    f.gridColumnCount = g.cols.length;
    f.gridRowGap    = Math.max(0, safeNumber(g.rowGap, 0));
    f.gridColumnGap = Math.max(0, safeNumber(g.colGap, 0));
    // Equal columns that fill the content width are 1fr each; anything else
    // keeps its resolved px. Rows stay FIXED (exact browser geometry).
    var contentW = safeNumber(ir.width, 0) - safeNumber(pad[1], 0) - safeNumber(pad[3], 0);
    var used = g.cols.reduce(function (a, c) { return a + c; }, 0) + g.colGap * (g.cols.length - 1);
    var equal = g.cols.every(function (c) { return Math.abs(c - g.cols[0]) < 0.5; });
    var flex = equal && Math.abs(used - contentW) < 1.5;
    f.gridColumnSizes = g.cols.map(function (c) {
      return flex ? { type: 'FLEX', value: 1 } : { type: 'FIXED', value: Math.max(0, c) };
    });
    f.gridRowSizes = g.rows.map(function (r) { return { type: 'FIXED', value: Math.max(0, r) }; });
    return true;
  } catch (e) {
    console.warn('[easyHTML] Native grid failed for "' + (ir.name || '?') + '", using flex fallback:', e);
    try { f.layoutMode = 'NONE'; } catch (e2) {}
    return false;
  }
}

/**
 * Places grid children at their CSS cell with spans. Children without a
 * usable position (or whose placement throws) are appended and auto-placed.
 * @private
 */
async function buildGridChildren(f, ir, layout) {
  var g = layout.grid;
  var children = ir.children || [];
  for (var i = 0; i < children.length; i++) {
    var childIR = children[i];
    var childNode = null;
    try { childNode = await buildFigmaNode(childIR); } catch (e) {
      console.warn('[easyHTML] Failed to buildFigmaNode for grid child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }
    if (!childNode) continue;
    var fl = childIR._flex || {};
    var gp = fl._gridPos;
    var isAbsolute = fl.position === 'absolute' || fl.position === 'fixed';
    var placed = false;
    if (gp && !isAbsolute) {
      try {
        f.appendChildAt(childNode, gp.row, gp.col);
        if (gp.rowSpan > 1) childNode.gridRowSpan = gp.rowSpan;
        if (gp.colSpan > 1) childNode.gridColumnSpan = gp.colSpan;
        placed = true;
      } catch (e) {
        console.warn('[easyHTML] Grid placement failed for child ' + i + ' in "' + (ir.name || '?') + '":', e);
      }
    }
    try {
      if (!childNode.parent || childNode.parent.id !== f.id) f.appendChild(childNode);
    } catch (e) {
      console.warn('[easyHTML] Failed to appendChild for grid child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }
    try {
      if (isAbsolute || !placed) {
        try { childNode.layoutPositioning = 'ABSOLUTE'; } catch (e) {}
        childNode.x = Math.round(safeNumber(childIR.x - ir.x, 0));
        childNode.y = Math.round(safeNumber(childIR.y - ir.y, 0));
      } else {
        // Stretched items (rect ≈ cell area) FILL the cell so they follow
        // the tracks; others keep their measured size.
        var cellW = sumSpan(g.cols, g.colGap, gp.col, gp.colSpan);
        var cellH = sumSpan(g.rows, g.rowGap, gp.row, gp.rowSpan);
        var textual = childIR.type === 'text' || childIR.type === 'rich_text';
        setSizingH(childNode, !textual && Math.abs(safeNumber(childIR.width, 0) - cellW) < 1.5 ? 'FILL' : 'FIXED');
        setSizingV(childNode, !textual && Math.abs(safeNumber(childIR.height, 0) - cellH) < 1.5 ? 'FILL' : 'FIXED');
      }
      registerStickNode(childNode, childIR);
    } catch (e) {
      console.warn('[easyHTML] Failed to size grid child ' + i + ' in "' + (ir.name || '?') + '":', e);
    }
  }
}

function sumSpan(tracks, gap, start, span) {
  var s = 0;
  for (var k = start; k < start + span && k < tracks.length; k++) s += tracks[k];
  return s + gap * Math.max(0, span - 1);
}

/**
 * Decides the initial sizing mode for a flex frame based on its role in the
 * tree (root slide, table row, regular container, absolute-only container, etc).
 * @private
 */
function configureFlexFrameSizing(f, ir, layout) {
  // isRoot (canvas-level slide): both axes FIXED — slide dimensions are intentional.
  if (ir.isRoot) {
    // A column page hugs its content: when fallback fonts reflow text shorter,
    // a fixed height would leave blank space at the bottom.
    f.primaryAxisSizingMode = layout.direction === 'row' ? 'FIXED' : 'AUTO';
    f.counterAxisSizingMode = 'FIXED';
    return;
  }

  // Table row: FIXED on both axes so cells can FILL the vertical axis.
  if (layout._isTr) {
    setSizingH(f, 'FIXED');
    setSizingV(f, 'FIXED');
    return;
  }

  // H2 FIX: Use wSemantic from IR to make informed initial H sizing decision.
  // 'auto' → HUG (content-sized), 'fill' → FILL, else FIXED (conservative).
  // This will be overridden by applyFlexChildSizing if parent demands otherwise.
  // WRAP FIX: If the layout wraps horizontally, it MUST NOT be HUG or FILL (since
  // FILL on an unattached node fails to HUG). It must be FIXED to force wrapping.
  var wSem = (ir._flex && ir._flex.wSemantic) || 'unknown';
  var isWrapRow = layout.wrap && layout.direction === 'row';
  
  if (wSem === 'auto') {
    setSizingH(f, isWrapRow ? 'FIXED' : 'HUG');
  } else if (wSem === 'fill') {
    // FILL needs an auto-layout parent, and this frame is not attached yet
    // (Figma rejects it); applyFlexChildSizing sets FILL after appendChild.
    setSizingH(f, (isWrapRow || !f.parent) ? 'FIXED' : 'FILL');
  } else {
    setSizingH(f, 'FIXED');
  }

  // Vertical default depends on child composition.
  var allChildren = ir.children || [];
  var hasAbsoluteKids = allChildren.some(function (c) {
    return c._flex && (c._flex.position === 'absolute' || c._flex.position === 'fixed');
  });
  var inFlowKids = allChildren.filter(function (c) {
    return !c._flex || (c._flex.position !== 'absolute' && c._flex.position !== 'fixed');
  });
  var hasGrowKids = inFlowKids.some(function (c) {
    return c._flex && (c._flex.flexGrow > 0);
  });

  if (hasAbsoluteKids || inFlowKids.length === 0) {
    // V: always FIXED — absolute children need a known height to anchor against.
    setSizingV(f, 'FIXED');
    // H: only force FIXED when wSemantic didn't express a clear intent.
    // A frame with width:auto that has a decorative absolute child (badge, icon)
    // should still HUG its in-flow content, not freeze at the DOM snapshot width.
    if (wSem !== 'auto' && wSem !== 'fill') setSizingH(f, 'FIXED');
  } else if (hasGrowKids) {
    // Grow children need externally-determined main-axis size.
    setSizingV(f, 'FIXED');
  } else if (ir.height <= 0) {
    setSizingV(f, 'FIXED');
    safeResize(f, ir.width || MIN_SIZE, MIN_SIZE);
  } else {
    // DOM-measured height vs natural content height. If the DOM rect is
    // meaningfully taller than what the children would naturally occupy,
    // there's extra height enforced by CSS (explicit height, grid row
    // stretch, min-height, align-items:stretch). Use FIXED to preserve it —
    // HUG would collapse the frame to content and lose that geometry.
    // WRAP FIX: If it's a wrapping column, vertical must be FIXED to wrap.
    var naturalH = computeNaturalHeight(ir, layout, inFlowKids);
    var hasExtraHeight = ir.height > naturalH + 2;
    var isWrapCol = layout.wrap && layout.direction !== 'row';
    setSizingV(f, (hasExtraHeight || isWrapCol) ? 'FIXED' : 'HUG');
  }
}

/**
 * Estimates the height a flex frame would have under HUG sizing — i.e. the
 * space the in-flow children actually need. Used to decide whether the DOM
 * measured height carries extra CSS-enforced space (grid stretch, explicit
 * height, etc.) that HUG would erase.
 *
 * For row layouts the children share a cross-axis height; take the max.
 * For column layouts they stack; sum + gaps.
 * For wrapped row layouts positions are authoritative; take the max bottom.
 * @private
 */
function computeNaturalHeight(ir, layout, inFlowKids) {
  var pad = layout.padding || [0, 0, 0, 0];
  var padV = (pad[0] || 0) + (pad[2] || 0);
  if (!inFlowKids || !inFlowKids.length) return padV;

  var gap = layout.gap || 0;

  if (layout.direction === 'row' && layout.wrap) {
    var maxBottom = 0;
    for (var i = 0; i < inFlowKids.length; i++) {
      var c = inFlowKids[i];
      var kidH = c.height || 0;
      // H3 FIX: same 5% text margin as row/column branches — Figma font metrics
      // can render text slightly taller than the browser measurement.
      if (c.type === 'rich_text' || c.type === 'text') kidH = kidH * 1.05;
      var cBottom = (c.y - ir.y) + kidH;
      if (cBottom > maxBottom) maxBottom = cBottom;
    }
    return maxBottom + (pad[2] || 0);
  }

  if (layout.direction === 'row') {
    var maxH = 0;
    for (var i = 0; i < inFlowKids.length; i++) {
      var h = inFlowKids[i].height || 0;
      // H3 FIX: Text nodes may render taller in Figma due to font metric
      // differences. Add 5% margin to prevent false FIXED sizing.
      if (inFlowKids[i].type === 'rich_text' || inFlowKids[i].type === 'text') {
        h = h * 1.05;
      }
      if (h > maxH) maxH = h;
    }
    return padV + maxH;
  }

  // Column (or unspecified).
  var sumH = 0;
  for (var i = 0; i < inFlowKids.length; i++) {
    var kidH = inFlowKids[i].height || 0;
    // H3 FIX: Same text margin for column layouts.
    if (inFlowKids[i].type === 'rich_text' || inFlowKids[i].type === 'text') {
      kidH = kidH * 1.05;
    }
    sumH += kidH;
  }
  return padV + sumH + Math.max(0, inFlowKids.length - 1) * gap;
}

/**
 * Width equivalent of computeNaturalHeight. For row layouts children stack
 * horizontally; for columns the max child width is the natural width.
 * @private
 */
function computeNaturalWidth(ir, layout, inFlowKids) {
  var pad = layout.padding || [0, 0, 0, 0];
  var padH = (pad[1] || 0) + (pad[3] || 0);
  if (!inFlowKids || !inFlowKids.length) return padH;

  var gap = layout.gap || 0;

  if (layout.direction === 'row' && layout.wrap) {
    var maxRight = 0;
    for (var i = 0; i < inFlowKids.length; i++) {
      var c = inFlowKids[i];
      var cRight = (c.x - ir.x) + (c.width || 0);
      if (cRight > maxRight) maxRight = cRight;
    }
    return maxRight + (pad[1] || 0);
  }

  if (layout.direction === 'row') {
    var sumW = 0;
    for (var i = 0; i < inFlowKids.length; i++) {
      sumW += inFlowKids[i].width || 0;
    }
    return padH + sumW + Math.max(0, inFlowKids.length - 1) * gap;
  }

  // Column: cross-axis width is max child width.
  var maxW = 0;
  for (var i = 0; i < inFlowKids.length; i++) {
    var w = inFlowKids[i].width || 0;
    if (w > maxW) maxW = w;
  }
  return padH + maxW;
}

/**
 * True when the child frame's DOM-measured main-axis dimension exceeds the
 * size its children would naturally occupy — indicating CSS-enforced extra
 * space (explicit height/width, grid row/column stretch, min-*). In that
 * case the parent's flex HUG rule must be overridden to FIXED.
 * @param {object} childIR
 * @param {boolean} parentIsRow - parent layoutMode === HORIZONTAL
 * @private
 */
function hasExtraMainSize(childIR, parentIsRow) {
  if (!childIR) return false;

  // H5 FIX: Short-circuit via CSS intent. If the element declared an explicit
  // width/height, it's definitionally FIXED — no need for geometric estimation.
  var fl = childIR._flex || {};
  if (parentIsRow && fl.wSemantic === 'fixed') return true;
  if (!parentIsRow && fl.hSemantic === 'fixed') return true;

  if (!childIR.layout || childIR.layout.layout !== 'flex') return false;
  var layout = childIR.layout;
  var inFlow = (childIR.children || []).filter(function (c) {
    return !c._flex || (c._flex.position !== 'absolute' && c._flex.position !== 'fixed');
  });
  if (parentIsRow) {
    var naturalW = computeNaturalWidth(childIR, layout, inFlow);
    // Larger: CSS-enforced size. Clearly smaller: shrunk by flex-shrink (HUG would re-grow it).
    return (childIR.width || 0) > naturalW + 2 || naturalW - (childIR.width || 0) > Math.max(2, naturalW * 0.08);
  }
  var naturalH = computeNaturalHeight(childIR, layout, inFlow);
  return (childIR.height || 0) > naturalH + 2 || naturalH - (childIR.height || 0) > Math.max(2, naturalH * 0.08);
}

/**
 * Block container: layoutMode NONE, children positioned by explicit x/y.
 * @private
 */
async function buildBlockFrame(f, ir) {
  f.layoutMode = 'NONE';

  var children = ir.children || [];
  for (var i = 0; i < children.length; i++) {
    var childIR = children[i];
    var childNode = null;
    try {
      childNode = await buildFigmaNode(childIR);
    } catch (e) {
      console.warn('[easyHTML] Failed to buildFigmaNode for block child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }
    
    if (!childNode) continue;

    try {
      f.appendChild(childNode);
    } catch (e) {
      console.warn('[easyHTML] Failed to appendChild for block child ' + i + ' in "' + (ir.name || '?') + '":', e);
      continue;
    }

    try {
      childNode.x = Math.round(safeNumber(childIR.x - ir.x, 0));
      childNode.y = Math.round(safeNumber(childIR.y - ir.y, 0));
      registerStickNode(childNode, childIR);
    } catch (e) {
      console.warn('[easyHTML] Failed to set x/y for block child ' + i + ' in "' + (ir.name || '?') + '":', e);
    }
  }
}

/**
 * SVG node builder. Uses figma.createNodeFromSvg() to parse the SVG markup.
 * Falls back to a labelled placeholder rectangle on parse failure.
 * @param {object} ir
 * @returns {Promise<SceneNode|null>}
 */
async function buildSvg(ir) {
  if (!ir.outerHTML) return null;
  var node;
  try {
    node = figma.createNodeFromSvg(ir.outerHTML);
  } catch (e) {
    if (ir.src) return buildImg(ir); // <img src=*.svg> the parser refused: keep it as an image
    var r   = figma.createRectangle();
    r.name  = (ir.name || 'svg') + ' [SVG parse error]';
    r.fills = [{ type: 'SOLID', color: { r: 0.88, g: 0.88, b: 0.9 }, opacity: 1 }];
    safeResize(r, ir.width, ir.height);
    return r;
  }
  node.name = ir.name || 'svg';
  // An <svg> root never paints a background in the browser; Figma's importer
  // sometimes gives the frame one (QR codes became solid light squares).
  try { if (node.type === 'FRAME') node.fills = []; } catch (e) {}
  safeResize(node, ir.width, ir.height);
  applyOpacity(node, ir.opacity);
  return node;
}

/**
 * Image node builder. Attempts to create an image fill from pre-fetched bytes.
 * Falls back to a labelled grey placeholder on fetch/create failure.
 * @param {object} ir
 * @returns {RectangleNode}
 */
function buildImg(ir) {
  var r     = figma.createRectangle();
  var src   = ir.src || '';
  var label = src ? src.split('/').pop().split('?')[0].substring(0, 50) : 'image';
  r.name = '[IMG] ' + label;
  safeResize(r, ir.width, ir.height);
  applyOpacity(r, ir.opacity);

  tagImageSource(r, [{ src: src || null, hiResSrc: ir.hiResSrc || null }], ir.scaleMode || 'FILL');

  if (ir._imageRef && _imageMapSession[ir._imageRef]) {
    var scaleMode = ir.scaleMode || 'FILL';
    r.fills = [{ type: 'IMAGE', imageHash: _imageMapSession[ir._imageRef], scaleMode: scaleMode }];
    r.name  = ir.role ? ir.name : label;
    if (ir.borderRadius) applyBorderRadius(r, ir.borderRadius);
    return r;
  } else if (ir.imageBytes && ir.imageBytes.length) {
    try {
      var img       = figma.createImage(ir.imageBytes);
      var scaleMode = ir.scaleMode || 'FILL';
      r.fills = [{ type: 'IMAGE', imageHash: img.hash, scaleMode: scaleMode }];
      r.name  = ir.role ? ir.name : label;

      // Inherit border radius from object-fit: cover clipping intent.
      if (ir.borderRadius) applyBorderRadius(r, ir.borderRadius);
      return r;
    } catch (e) { /* bytes invalid — fall through to placeholder */ }
  }

  r.fills = [{ type: 'SOLID', color: { r: 0.87, g: 0.87, b: 0.87 }, opacity: 1 }];
  if (ir.borderRadius) applyBorderRadius(r, ir.borderRadius);
  return r;
}

/**
 * Pseudo-element dispatcher (::before / ::after).
 * Pseudo elements arrive as synthetic IR nodes with either fullText (text) or
 * bare styles (decorative). Delegates to the appropriate builder.
 * @param {object} ir
 * @returns {Promise<SceneNode|null>}
 */
async function buildPseudo(ir) {
  if (ir.fullText !== undefined) return await buildRichText(ir);
  return buildRect(ir);
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 8 — DISPATCHER
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Routes an IR node to the correct builder based on its `type` field.
 * @param {object} ir
 * @returns {Promise<SceneNode|null>}
 */
async function buildFigmaNode(ir) {
  if (!ir) return null;
  var built = await buildFigmaNodeInner(ir);
  if (built && (ir.role || ir.selector)) {
    // Semantic metadata from the page source (ui.html SECTION 25): the
    // element kind ("Card", "Button") and a CSS selector to find it again.
    try {
      if (ir.role) built.setPluginData('easyhtml-role', ir.role);
      if (ir.selector) built.setPluginData('easyhtml-selector', ir.selector);
    } catch (e) {}
  }
  // CSS aspect-ratio → proportion locked in Figma.
  if (built && ir.aspectRatio) { try { built.lockAspectRatio(); } catch (e) {} }
  return built;
}

async function buildFigmaNodeInner(ir) {
  if ((ir.hover || ir.states) && !ir._hoverQueued) return await buildAndQueueHover(ir);
  if (ir.type === 'rich_text') return await buildRichText(ir);
  if (ir.type === 'text')      return await buildText(ir);
  if (ir.type === 'svg')       return await buildSvg(ir);
  if (ir.type === 'pseudo')    return await buildPseudo(ir);
  if (ir.type === 'rect' || ir.type === 'img') {
    var leaf = ir.type === 'rect' ? buildRect(ir) : buildImg(ir);
    await applyImagePosition(leaf, ir.type === 'img' ? ir.objectPosition : (ir.styles || {}).bgPosition, ir.width, ir.height);
    return leaf;
  }
  var frame = await buildFrame(ir);
  await applyImagePosition(frame, (ir.styles || {}).bgPosition, ir.width, ir.height);
  registerForComponents(ir, frame);
  return frame;
}

/**
 * object-position / background-position with cover: turns each FILL image
 * paint into CROP with the offset the browser used (FILL always centres).
 * @param {SceneNode} node
 * @param {{x:number,xPx:boolean,y:number,yPx:boolean}|null} pos
 */
async function applyImagePosition(node, pos, w, h) {
  if (!pos || !node || !(w > 0) || !(h > 0)) return;
  try {
    var fills = (node.fills || []).slice();
    var changed = false;
    for (var i = 0; i < fills.length; i++) {
      var p = fills[i];
      if (p.type !== 'IMAGE' || p.scaleMode !== 'FILL' || !p.imageHash) continue;
      var im = figma.getImageByHash(p.imageHash);
      var size = im ? await im.getSizeAsync() : null;
      if (!size || !size.width || !size.height) continue;
      var sc = Math.max(w / size.width, h / size.height);
      var rw = size.width * sc, rh = size.height * sc;
      var ox = pos.xPx ? pos.x : (w - rw) * pos.x;
      var oy = pos.yPx ? pos.y : (h - rh) * pos.y;
      ox = Math.min(0, Math.max(w - rw, ox)); // keep the crop inside the image
      oy = Math.min(0, Math.max(h - rh, oy));
      var np = { type: 'IMAGE', imageHash: p.imageHash, scaleMode: 'CROP', imageTransform: [[w / rw, 0, -ox / rw], [0, h / rh, -oy / rh]] };
      if (p.opacity !== undefined) np.opacity = p.opacity;
      if (p.visible !== undefined) np.visible = p.visible;
      if (p.blendMode !== undefined) np.blendMode = p.blendMode;
      fills[i] = np;
      changed = true;
    }
    if (changed) node.fills = fills;
  } catch (e) {}
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 11 — DESIGN SYSTEM PASS (components, variables, styles)
//
// Runs after every root is built and placed. Two independent passes:
//   1. Components: structurally identical subtrees (same tags/layout/widths,
//      text content ignored) become one main component + instances. Text and
//      image differences are written back as instance overrides.
//   2. Tokens: solid colors → COLOR variables (CSS :root names when the page
//      declares them), typography → Text Styles, shadows → Effect Styles.
//      Existing local variables/styles with the same value are reused, so a
//      re-import binds to the file's design system instead of duplicating it.
// ═══════════════════════════════════════════════════════════════════════════

/** IR signature → list of built SceneNodes (filled during buildFigmaNode). */
var _sigNodes = {}; _variantOf = {};
/** node id → { key, mod } from irVariantKey / the modifier classes. */
var _variantOf = {};

function _hashStr(str) {
  var h = 5381;
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * Stable part of the layer key "tag.class#id": ids, digits, generated hashes
 * and BEM modifiers ("--primary") are per-copy noise, not structure.
 */
function stableKey(ir) {
  var k = String(ir.nodeKey || String(ir.name || '').split(' / ')[0]).replace(/#.*$/, '');
  var dot = k.indexOf('.');
  if (dot < 0) return k.replace(/\d+/g, '');
  var tag = k.slice(0, dot), cls = k.slice(dot + 1);
  if (/^(css|sc|jsx|emotion|e|tw|svelte|astro)-|^_?[a-zA-Z]{1,3}\d|^(?=[a-z0-9]*\d)[a-z0-9]{5,8}$/.test(cls)) return tag;
  cls = cls.replace(/--.*$/, '').replace(/^(is|has)-.*$/, '').replace(/\d+/g, '').replace(/[-_]+$/, '');
  return cls ? tag + '.' + cls : tag;
}

/** Width for the signature: FILL items match any width, others in 8px buckets. */
function sigWidth(ir) {
  var f = ir._flex;
  if (f && (f.wSemantic === 'fill' || f.flexGrow > 0)) return 'F';
  return String(Math.round(safeNumber(ir.width, 0) / 8));
}

/**
 * Structural signature of an IR subtree. Text content, image sources,
 * background colors and modifier classes are left out (they become
 * overrides or variants, see irVariantKey); SVG markup is included so two
 * different icons never share a component. `top` drops the root width:
 * instances are resized to each copy anyway.
 * shortcut: 8px buckets can split two widths across a bucket edge; upgrade to clustering if it shows up.
 */
function irSignature(ir, top) {
  if (!ir) return '';
  if (top) return ir.type === 'frame' || ir.type === undefined ? irFrameSig(ir, '') : irSignature(ir);
  if (ir._sig) return ir._sig;
  var sig;
  if (ir.type === 'rich_text' || ir.type === 'text') {
    var st = (ir.ranges && ir.ranges[0] && ir.ranges[0].styles) || {};
    sig = 't:' + (st.fontFamily || '') + ':' + (st.fontWeight || '') + ':' + Math.round(safeNumber(st.fontSize, 0));
  } else if (ir.type === 'svg') {
    // Colors are a variant concern (an icon in a ghost vs primary button).
    sig = 's:' + _hashStr(String(ir.outerHTML || '').replace(/(fill|stroke|color)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^;"'\s>]+)/gi, '$1'));
  } else if (ir.type === 'img') {
    sig = 'i:' + sigWidth(ir) + 'x' + Math.round(safeNumber(ir.height, 0) / 8);
  } else if (ir.type === 'rect') {
    sig = 'r:' + sigWidth(ir);
  } else {
    sig = irFrameSig(ir, sigWidth(ir));
  }
  ir._sig = sig;
  return sig;
}
function irFrameSig(ir, w) {
  var l = ir.layout || {};
  var kids = (ir.children || []).map(function (c) { return irSignature(c); }).join(',');
  return 'f:' + stableKey(ir) + ':' + (l.layout || '') + ':' + (l.direction || '') + ':' + w + '[' + kids + ']';
}

/** What tells variants apart: modifier classes and background colors, whole subtree. */
function irVariantKey(ir) {
  if (!ir) return '';
  var s = ir.styles || {};
  var bg = s.background ? colorKey(s.background) : '-';
  if (ir.type === 'svg') bg = _hashStr(ir.outerHTML || '');
  var st = ir.ranges && ir.ranges[0] && ir.ranges[0].styles;
  if (st && st.color) bg = colorKey(st.color); // single-style text overrides carry characters only
  var kids = (ir.children || []).map(irVariantKey).join(',');
  return (ir.variant || '') + ':' + bg + (kids ? '[' + kids + ']' : '');
}

function irNodeCount(ir) {
  if (!ir) return 0;
  if (ir._count) return ir._count; // memoised: called for every frame
  var n = 1;
  var kids = ir.children || [];
  for (var i = 0; i < kids.length; i++) n += irNodeCount(kids[i]);
  ir._count = n;
  return n;
}

/** Called from buildFigmaNode for every built frame-like node. */
function registerForComponents(ir, node) {
  if (!_session || !_session.options || !_session.options.components) return;
  if (!node || node.type !== 'FRAME' || ir.isRoot) return;
  if (ir.type !== 'frame' && ir.type !== undefined) return;
  // Table rows/cells repeat by nature: as components they are noise, not design system.
  var lay = ir.layout || {};
  if (lay._isTable || lay._isTr || lay._isTd || (ir._flex && ir._flex._isTableCell)) return;
  // Only meaningful groups: at least one container + two leaves.
  if (irNodeCount(ir) < 3) return;
  var sig = irSignature(ir, true);
  _variantOf[node.id] = { key: irVariantKey(ir), mod: ir.variant || '' };
  (_sigNodes[sig] = _sigNodes[sig] || []).push(node);
}

function nodeDepth(node) {
  var d = 0;
  var p = node.parent;
  while (p && p.type !== 'PAGE' && p.type !== 'DOCUMENT') { d++; p = p.parent; }
  return d;
}

function isInsideInstanceOrComponent(node) {
  var p = node.parent;
  while (p && p.type !== 'PAGE') {
    if (p.type === 'INSTANCE' || p.type === 'COMPONENT') return true;
    p = p.parent;
  }
  return false;
}

function flattenTree(node) {
  var out = [node];
  if ('findAll' in node) out = out.concat(node.findAll(function () { return true; }));
  return out;
}

async function copyTextOverride(src, dst) {
  if (src.characters === dst.characters) return;
  var segs = src.getStyledTextSegments(['fontName', 'fontSize', 'fills', 'textDecoration', 'hyperlink']);
  for (var i = 0; i < segs.length; i++) {
    try { await figma.loadFontAsync(segs[i].fontName); } catch (e) {}
  }
  try { await figma.loadFontAsync(dst.getRangeFontName(0, 1)); } catch (e) {}
  dst.characters = src.characters;
  // Layer name follows the content (an instance otherwise keeps the main's text as name).
  if (dst.name !== src.name) { try { dst.name = src.name; } catch (e) {} }
  // Single-style text: characters only, so the instance keeps following the
  // main component's typography (and the Text Style applied to it later).
  if (segs.length <= 1) {
    if (segs[0] && segs[0].hyperlink) { try { dst.setRangeHyperlink(0, dst.characters.length, segs[0].hyperlink); } catch (e) {} }
    return;
  }
  for (var j = 0; j < segs.length; j++) {
    var sg = segs[j];
    try { dst.setRangeFontName(sg.start, sg.end, sg.fontName); } catch (e) {}
    try { dst.setRangeFontSize(sg.start, sg.end, sg.fontSize); } catch (e) {}
    try { dst.setRangeFills(sg.start, sg.end, sg.fills); } catch (e) {}
    try { dst.setRangeTextDecoration(sg.start, sg.end, sg.textDecoration); } catch (e) {}
    try { if (sg.hyperlink) dst.setRangeHyperlink(sg.start, sg.end, sg.hyperlink); } catch (e) {}
  }
}

function copyLayoutChildProps(src, dst) {
  var parent = src.parent;
  var inAuto = parent && 'layoutMode' in parent && parent.layoutMode !== 'NONE';
  if (inAuto && src.layoutPositioning !== 'ABSOLUTE') {
    try { dst.layoutSizingHorizontal = src.layoutSizingHorizontal; } catch (e) {}
    try { dst.layoutSizingVertical   = src.layoutSizingVertical;   } catch (e) {}
    try { dst.layoutGrow  = src.layoutGrow;  } catch (e) {}
    try { dst.layoutAlign = src.layoutAlign; } catch (e) {}
  } else {
    if (inAuto) { try { dst.layoutPositioning = 'ABSOLUTE'; } catch (e) {} }
    dst.x = src.x;
    dst.y = src.y;
  }
  try {
    if (dst.layoutSizingHorizontal === 'FIXED' || !inAuto) dst.resize(src.width, dst.height);
    if (dst.layoutSizingVertical   === 'FIXED' || !inAuto) dst.resize(dst.width, src.height);
  } catch (e) {}
}

/** Replaces `node` by an instance of `main`, carrying text/image overrides. */
async function replaceWithInstance(node, main) {
  var parent = node.parent;
  if (!parent) return false;
  var inst = main.createInstance();
  var srcList = flattenTree(node);
  var dstList = flattenTree(inst);
  if (srcList.length !== dstList.length) { inst.remove(); return false; }

  var idx = parent.children.indexOf(node);
  parent.insertChild(idx, inst);
  copyLayoutChildProps(node, inst);
  inst.name = node.name;

  for (var i = 1; i < srcList.length; i++) {
    var s = srcList[i], d = dstList[i];
    if (s.type !== d.type) continue;
    try {
      if (s.type === 'TEXT') {
        await copyTextOverride(s, d);
      } else if ('fills' in s && s.fills !== figma.mixed) {
        var hasImage = s.fills.some(function (p) { return p.type === 'IMAGE'; });
        if (hasImage) d.fills = s.fills;
      }
      if (s.visible !== d.visible) d.visible = s.visible;
    } catch (e) {}
  }
  protoCarryOver(srcList, dstList); // SECTION 12: keep prototype link tags
  node.remove();
  return inst;
}

/**
 * Component name from the semantic role shared by its copies ("Card",
 * "Button / Primary"), so the Assets panel reads like a design system:
 * the copy-specific label ("Card / Plano Pro") stays on the instances.
 * The description keeps where it came from (selector + page).
 */
function nameComponent(main, copies, firstName) {
  var role = '';
  try { role = main.getPluginData('easyhtml-role'); } catch (e) {}
  var base = role || String(firstName || main.name).split(' / ')[0];
  if (base) {
    var nm = base, n = 2;
    while (_usedComponentNames[nm]) nm = base + ' ' + (n++);
    _usedComponentNames[nm] = true;
    main.name = nm;
    _lastComponentName = nm;
  }
  try {
    var sel = main.getPluginData('easyhtml-selector');
    var url = (_session && _session.options && _session.options.meta && _session.options.meta.url) || '';
    var desc = [];
    desc.push(copies.length + ' ocorrência(s) na página importada.');
    if (sel) desc.push('Seletor: ' + sel);
    if (url) desc.push('Origem: ' + url);
    main.description = desc.join('\n');
  } catch (e) {}
}
var _usedComponentNames = {};
var _lastComponentName = '';

function _textsOf(node) {
  return flattenTree(node).map(function (n) {
    if (n.type !== 'TEXT') return null;
    var single = true;
    try { single = n.getStyledTextSegments(['fontName', 'fontSize', 'fills']).length <= 1; } catch (e) {}
    return { chars: n.characters, single: single };
  });
}

/** "btn--primary is-active" modifiers → "Primary Active" (variant value). */
function variantLabel(mod) {
  return String(mod || '').split(/\s+/).filter(Boolean).map(function (m) {
    return m.replace(/^.*--|^(is|has)-/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }).join(' ');
}

/**
 * Texts that change between copies become TEXT component properties on
 * `owner` (main or component set), bound in every main and set per instance.
 * Only single-style texts: a property would flatten mixed styling.
 */
function addTextProperties(owner, mains, insts, texts) {
  var ref = texts[0];
  var n = 0;
  for (var i = 1; i < ref.length; i++) {
    if (!ref[i]) continue;
    var vary = false, ok = true;
    for (var c = 0; c < texts.length; c++) {
      var t = texts[c][i];
      if (!t || !t.single) { ok = false; break; }
      if (t.chars !== ref[i].chars) vary = true;
    }
    if (!ok || !vary) continue;
    var key;
    try { key = owner.addComponentProperty(n ? 'Text ' + (n + 1) : 'Text', 'TEXT', ref[i].chars); }
    catch (e) { console.warn('[easyHTML] addComponentProperty failed:', e); return; }
    n++;
    mains.forEach(function (m) {
      var d = flattenTree(m)[i];
      try { if (d && d.type === 'TEXT') d.componentPropertyReferences = { characters: key }; } catch (e) {}
    });
    insts.forEach(function (it) {
      var props = {};
      props[key] = it.texts[i] ? it.texts[i].chars : ref[i].chars;
      try { it.inst.setProperties(props); } catch (e) {}
    });
  }
}

/** Puts the component set to the right of everything on the page. */
function placeBeside(set) {
  var maxX = 0;
  figma.currentPage.children.forEach(function (c) { if (c !== set) maxX = Math.max(maxX, c.x + c.width); });
  try { set.x = maxX + 200; set.y = 0; } catch (e) {}
}

async function componentizeRepeated() {
  _usedComponentNames = {};
  var groups = [];
  Object.keys(_sigNodes).forEach(function (sig) {
    // Earlier passes (hover variants) may have replaced some of these nodes.
    var nodes = _sigNodes[sig].filter(function (n) { return !n.removed; });
    if (nodes.length >= 2) groups.push(nodes);
  });
  // Outer containers first: once a card becomes an instance, its inner
  // repeated pieces are already covered and are skipped below.
  groups.sort(function (a, b) { return nodeDepth(a[0]) - nodeDepth(b[0]); });

  var made = 0, instances = 0, sets = 0;
  for (var g = 0; g < groups.length; g++) {
    // Nodes in hover component sets stay out (isInsideComponentSet).
    var alive = groups[g].filter(function (n) {
      return !n.removed && n.type === 'FRAME' && !isInsideInstanceOrComponent(n) && !isInsideComponentSet(n);
    });
    if (alive.length < 2) continue;
    var texts = alive.map(_textsOf);
    var instName = alive[0].name;
    // Same structure, different modifiers/colors → one variant per style.
    var subs = [], byKey = {};
    alive.forEach(function (n, i) {
      var v = _variantOf[n.id] || { key: '', mod: '' };
      if (!byKey[v.key]) { byKey[v.key] = { mod: v.mod, items: [] }; subs.push(byKey[v.key]); }
      byKey[v.key].items.push(i);
    });
    var mains = [], insts = [], mainTexts = [];
    for (var si = 0; si < subs.length; si++) {
      var first = alive[subs[si].items[0]];
      var main;
      try { main = figma.createComponentFromNode(first); }
      catch (e) { console.warn('[easyHTML] createComponentFromNode failed:', e); continue; }
      mains.push(main);
      mainTexts.push(texts[subs[si].items[0]]);
      subs[si].main = main;
      if (subs.length > 1) {
        // The main moves into the set: an instance takes its place on the page.
        try {
          var fi = main.createInstance();
          main.parent.insertChild(main.parent.children.indexOf(main), fi);
          copyLayoutChildProps(main, fi);
          fi.name = main.name;
          insts.push({ inst: fi, texts: texts[subs[si].items[0]] });
          instances++;
        } catch (e) { console.warn('[easyHTML] variant instance failed:', e); }
      }
      for (var k = 1; k < subs[si].items.length; k++) {
        var idx = subs[si].items[k];
        try {
          var inst = await replaceWithInstance(alive[idx], main);
          if (inst) { instances++; insts.push({ inst: inst, texts: texts[idx] }); }
        } catch (e) { console.warn('[easyHTML] instance swap failed:', e); }
      }
    }
    if (!mains.length) continue;
    made += mains.length;
    _lastComponentName = '';
    nameComponent(mains[0], alive, instName);
    var owner = mains[0];
    if (mains.length > 1) {
      var used = {};
      mains.forEach(function (m, i) {
        var v = variantLabel(subs[i].mod) || (i === 0 ? 'Default' : 'Style ' + (i + 1));
        while (used[v]) v += ' ' + (i + 1);
        used[v] = true;
        resetVariantChildProps(m);
        m.name = 'Variant=' + v;
      });
      try {
        var set = figma.combineAsVariants(mains, figma.currentPage);
        set.name = _lastComponentName || instName;
        styleComponentSet(set);
        placeBeside(set);
        owner = set;
        sets++;
      } catch (e) { console.warn('[easyHTML] combineAsVariants failed:', e); }
    }
    addTextProperties(owner, mains, insts, mainTexts.concat(insts.map(function (it) { return it.texts; })));
  }
  return { components: made, instances: instances, componentSets: sets };
}

// ── Tokens ────────────────────────────────────────────────────────────────

function _hex2(v) { var h = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16); return h.length === 1 ? '0' + h : h; }
function colorKey(c) { return (_hex2(c.r) + _hex2(c.g) + _hex2(c.b)).toUpperCase(); }

/** Human-readable family for an unnamed color: gray/red/…/purple. */
function colorFamily(c) {
  var max = Math.max(c.r, c.g, c.b), min = Math.min(c.r, c.g, c.b);
  var l = (max + min) / 2, d = max - min;
  if (d < 0.08) return l > 0.97 ? 'white' : (l < 0.04 ? 'black' : 'gray');
  var h;
  if (max === c.r)      h = ((c.g - c.b) / d) % 6;
  else if (max === c.g) h = (c.b - c.r) / d + 2;
  else                  h = (c.r - c.g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 345) return 'red';
  if (h < 45)  return 'orange';
  if (h < 70)  return 'yellow';
  if (h < 165) return 'green';
  if (h < 200) return 'teal';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}

function cssTokenToVarName(name) {
  var n = name.replace(/^--/, '').replace(/[-_]+/g, '-').replace(/^color-|^clr-/, '');
  // Figma refuses ".", "{", "}" and "$" ("invalid variable name"), empty
  // names and empty groups ("//", leading/trailing "/").
  n = n.replace(/[.{}$]+/g, '-').replace(/\/{2,}/g, '/').replace(/^[\/-]+|[\/-]+$/g, '').trim();
  return n || 'color';
}

function sizeBucket(size) {
  if (size >= 40) return 'Display';
  if (size >= 28) return 'Heading';
  if (size >= 20) return 'Title';
  if (size >= 15) return 'Body Large';
  if (size >= 13) return 'Body';
  return 'Caption';
}

// Semantic role from the layer or its nearest ancestors (names come from SEM_TAGS in ui.html).
var TEXT_ROLES = { Paragraph: 'Body', 'Code Block': 'Code', Caption: 'Caption', Label: 'Label', Button: 'Button', Link: 'Link', Code: 'Code' };
var TAG_ROLES = { h1: 'Heading 1', h2: 'Heading 2', h3: 'Heading 3', h4: 'Heading 4', h5: 'Heading 5', h6: 'Heading 6',
  p: 'Paragraph', a: 'Link', button: 'Button', code: 'Code', pre: 'Code Block', label: 'Label', figcaption: 'Caption', small: 'Caption' };
function textRole(node) {
  for (var d = 0, n = node; n && d < 4; d++, n = n.parent) {
    var role = '', sel = '';
    try { role = n.getPluginData('easyhtml-role'); sel = n.getPluginData('easyhtml-selector'); } catch (e) {}
    var tg = /(?:^|[\s>+~])([a-z][a-z0-9]*)[^\s>+~]*$/.exec(sel);
    if (!role && tg) role = TAG_ROLES[tg[1]] || '';
    var m =/^(Heading [1-6]|Code Block|Paragraph|Caption|Label|Button|Link|Code)\b/.exec(role || n.name || '');
    if (m) return TEXT_ROLES[m[1]] || m[1];
  }
  return null;
}

function textStyleKey(seg) {
  var lh = seg.lineHeight && seg.lineHeight.unit !== 'AUTO' ? seg.lineHeight.unit + Math.round(seg.lineHeight.value * 100) / 100 : 'AUTO';
  var ls = seg.letterSpacing ? seg.letterSpacing.unit + Math.round(seg.letterSpacing.value * 100) / 100 : '0';
  return [seg.fontName.family, seg.fontName.style, Math.round(seg.fontSize * 100) / 100, lh, ls, seg.textCase || 'ORIGINAL'].join('|');
}

/**
 * Looks for COLOR variables in the team libraries enabled in this file whose
 * resolved value matches one of `wanted` (colorKey → true). Imports only the
 * variables it needs to read; semantic tokens (alias values) win over
 * primitives with the same color. Needs the "teamlibrary" permission.
 * @returns {Promise<Object<string, Variable>>} colorKey → imported variable
 */
var _libColorIndex = null; // colorKey → library variable, built once per plugin run

async function findLibraryColorVariables(wanted) {
  if (!figma.teamLibrary || !figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync) return {};
  if (!_libColorIndex) _libColorIndex = await buildLibraryColorIndex();
  var res = {};
  Object.keys(wanted).forEach(function (k) { if (_libColorIndex[k]) res[k] = _libColorIndex[k]; });
  return res;
}

async function buildLibraryColorIndex() {
  var libColls = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
  var out = {}, outIsAlias = {};
  var budget = 400;                       // imports are network calls: cap them
  var collCache = {};
  async function resolveColor(v, depth) {
    if (!v || depth > 6) return null;
    var coll = collCache[v.variableCollectionId];
    if (coll === undefined) {
      coll = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      collCache[v.variableCollectionId] = coll;
    }
    var modeId = coll ? coll.defaultModeId : Object.keys(v.valuesByMode)[0];
    var val = v.valuesByMode[modeId];
    if (val === undefined) val = v.valuesByMode[Object.keys(v.valuesByMode)[0]];
    if (val && val.type === 'VARIABLE_ALIAS') {
      var target = await figma.variables.getVariableByIdAsync(val.id);
      return resolveColor(target, depth + 1);
    }
    return (val && typeof val === 'object' && 'r' in val) ? val : null;
  }
  for (var ci = 0; ci < libColls.length && budget > 0; ci++) {
    var libVars;
    try { libVars = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(libColls[ci].key); }
    catch (e) { continue; }
    for (var vi = 0; vi < libVars.length && budget > 0; vi++) {
      if (libVars[vi].resolvedType !== 'COLOR') continue;
      budget--;
      var v;
      try { v = await figma.variables.importVariableByKeyAsync(libVars[vi].key); } catch (e) { continue; }
      var raw = v.valuesByMode[Object.keys(v.valuesByMode)[0]];
      var isAlias = !!(raw && raw.type === 'VARIABLE_ALIAS');
      var col;
      try { col = await resolveColor(v, 0); } catch (e) { col = null; }
      if (!col || (col.a !== undefined && col.a < 0.99)) continue;
      var k = colorKey(col);
      if (!out[k] || (isAlias && !outIsAlias[k])) { out[k] = v; outIsAlias[k] = isAlias; }
    }
  }
  return out;
}

async function applyTokens(roots, cssTokens, extra) {
  extra = extra || {};
  var themeOf = extra.themes || {};          // root id → 'dark' | 'light' | 'auto'
  var all = [];
  var isDarkNode = {};                       // node id → true when under a dark root
  for (var r = 0; r < roots.length; r++) {
    var nodesOfRoot = flattenTree(roots[r]);
    var dark = themeOf[roots[r].id] === 'dark';
    for (var nr = 0; nr < nodesOfRoot.length; nr++) if (dark) isDarkNode[nodesOfRoot[nr].id] = true;
    all = all.concat(nodesOfRoot);
  }
  // Instances (and their sublayers) inherit from their main component:
  // binding there would create overrides, and overrides survive variant
  // swaps, which would cancel the color change of hover variants.
  all = all.filter(function (n) { return n.type !== 'INSTANCE' && !isInsideInstanceOrComponent(n); });
  var hasDarkRoots = Object.keys(isDarkNode).length > 0;
  var hasLightRoots = roots.some(function (rt) { return themeOf[rt.id] !== 'dark'; });

  // ── 1. Colors → variables ───────────────────────────────────────────────
  // Usage is counted on light/auto frames; dark frames reuse the same
  // variables through a "Dark" mode when the page declares dark tokens.
  var usage = {};          // key → { color, count }
  function countPaints(paints) {
    if (!paints || paints === figma.mixed) return;
    for (var i = 0; i < paints.length; i++) {
      var p = paints[i];
      if (p.type !== 'SOLID' || p.visible === false || p.boundVariables && p.boundVariables.color) continue;
      var k = colorKey(p.color);
      usage[k] = usage[k] || { color: p.color, count: 0 };
      usage[k].count++;
    }
  }
  for (var i = 0; i < all.length; i++) {
    var n = all[i];
    if (hasLightRoots && isDarkNode[n.id]) continue;
    if (n.type === 'TEXT') {
      var segs = n.getStyledTextSegments(['fills']);
      for (var si = 0; si < segs.length; si++) countPaints(segs[si].fills);
    } else {
      if ('fills' in n) countPaints(n.fills);
      if ('strokes' in n) countPaints(n.strokes);
    }
  }

  var cssByKey = {};       // light color key → token name
  var darkByName = {};     // token name → dark color
  (cssTokens || []).forEach(function (t) {
    if (!t || !t.color) return;
    var k = colorKey(hasLightRoots ? t.color : (t.dark || t.color));
    var nm = cssTokenToVarName(t.name);
    if (!cssByKey[k]) cssByKey[k] = nm;
    if (t.dark) darkByName[nm] = t.dark;
  });

  // Reuse local COLOR variables with an identical value.
  var existingByKey = {};
  var collections = await figma.variables.getLocalVariableCollectionsAsync();
  var localVars = await figma.variables.getLocalVariablesAsync('COLOR');
  for (var lv = 0; lv < localVars.length; lv++) {
    var v = localVars[lv];
    var coll = collections.filter(function (c) { return c.id === v.variableCollectionId; })[0];
    if (!coll) continue;
    var val = v.valuesByMode[coll.defaultModeId];
    if (val && typeof val === 'object' && 'r' in val && (val.a === undefined || val.a > 0.99)) {
      existingByKey[colorKey(val)] = existingByKey[colorKey(val)] || v;
    }
  }

  var keys = Object.keys(usage);
  // Library variables (published + enabled in this file) for colors that have
  // no local match yet. Local variables keep priority.
  var libByKey = {};
  if (extra && extra.libraryVars) {
    var wanted = {};
    for (var wk = 0; wk < keys.length; wk++) if (!existingByKey[keys[wk]]) wanted[keys[wk]] = true;
    if (Object.keys(wanted).length) {
      try { libByKey = await findLibraryColorVariables(wanted); }
      catch (e) { console.warn('[easyHTML] library variables unavailable:', e); }
    }
  }
  var varByKey = {};
  var created = { variables: 0, textStyles: 0, effectStyles: 0, colorStyles: 0, reused: 0, libraryVars: 0, darkMode: false };
  var targetColl = null;
  var usedNames = {};
  var namedVars = {};      // token name → variable created for it
  for (var ki = 0; ki < keys.length; ki++) {
    var key = keys[ki];
    if (existingByKey[key]) { varByKey[key] = existingByKey[key]; created.reused++; continue; }
    if (libByKey[key]) { varByKey[key] = libByKey[key]; created.libraryVars++; continue; }
    // Unnamed colors used once are usually incidental — keep them raw.
    if (!cssByKey[key] && usage[key].count < 2) continue;
    if (!targetColl) {
      targetColl = collections.filter(function (c) { return c.name === 'HTML Import'; })[0]
        || figma.variables.createVariableCollection('HTML Import');
      var collVarByName = {};
      localVars.forEach(function (lv2) { if (lv2.variableCollectionId === targetColl.id) collVarByName[lv2.name] = lv2; });
    }
    var base = cssByKey[key] ? cssByKey[key] : 'color/' + colorFamily(usage[key].color) + '/' + key;
    var name = base, dup = 2;
    // Outside a re-import, never repaint another import's variable that
    // happens to share the token name: use a suffix instead.
    while (usedNames[name] || (!extra.reimport && collVarByName[name])) name = base + '-' + (dup++);
    usedNames[name] = true;
    try {
      // Re-import after a token changed value (--primary blue → red): the
      // variable keeps its name and identity, only the value is updated.
      var nv = collVarByName[name] || figma.variables.createVariable(name, targetColl, 'COLOR');
      var c = usage[key].color;
      nv.setValueForMode(targetColl.defaultModeId, { r: c.r, g: c.g, b: c.b, a: 1 });
      try { nv.scopes = ['ALL_FILLS', 'STROKE_COLOR', 'EFFECT_COLOR']; } catch (e) {}
      varByKey[key] = nv;
      if (cssByKey[key]) namedVars[cssByKey[key]] = nv;
      created.variables++;
    } catch (e) { console.warn('[easyHTML] createVariable failed for', name, e); }
  }

  // ── Dark mode: a second mode on the collection, filled from dark tokens ──
  var darkModeId = null;
  var darkVarByKey = {};
  if (hasDarkRoots && hasLightRoots && targetColl && Object.keys(darkByName).length) {
    try {
      var existingDark = targetColl.modes.filter(function (m) { return /dark|escuro/i.test(m.name); })[0];
      darkModeId = existingDark ? existingDark.modeId : targetColl.addMode('Dark');
      var defMode = targetColl.modes.filter(function (m) { return m.modeId === targetColl.defaultModeId; })[0];
      if (defMode && /^mode 1$/i.test(defMode.name)) targetColl.renameMode(defMode.modeId, 'Light');
      created.darkMode = true;
    } catch (e) {
      darkModeId = null; // e.g. plan limited to one mode per collection
      created.darkModeError = String(e && e.message || e);
    }
    if (darkModeId) {
      Object.keys(darkByName).forEach(function (nm) {
        var dv = namedVars[nm];
        if (!dv) return;
        var dc = darkByName[nm];
        try { dv.setValueForMode(darkModeId, { r: dc.r, g: dc.g, b: dc.b, a: 1 }); } catch (e) {}
        darkVarByKey[colorKey(dc)] = darkVarByKey[colorKey(dc)] || dv;
      });
    }
  }

  function bindPaints(paints, dark) {
    var changed = false;
    var out = paints.map(function (p) {
      if (p.type !== 'SOLID' || p.boundVariables && p.boundVariables.color) return p;
      // Translucent paints stay raw: in Figma binding them (and the matching
      // style pass) ended up opaque (white 12% cards turned solid white).
      if (p.opacity !== undefined && p.opacity < 0.99) return p;
      var k = colorKey(p.color);
      var vv = dark ? (darkModeId ? darkVarByKey[k] : null) || (varByKey[k] && !darkByNameHasVar(varByKey[k]) ? varByKey[k] : null)
                    : varByKey[k];
      if (!vv) return p;
      changed = true;
      return figma.variables.setBoundVariableForPaint(p, 'color', vv);
    });
    return changed ? out : null;
  }
  // A themed variable must not bind a dark-frame color that merely equals
  // its light value (it would flip to the dark value under the Dark mode).
  function darkByNameHasVar(vr) {
    return Object.keys(darkByName).some(function (nm) { return namedVars[nm] === vr; });
  }

  for (var bi = 0; bi < all.length; bi++) {
    var bn = all[bi];
    var dk = !!isDarkNode[bn.id] && hasLightRoots;
    try {
      if (bn.type === 'TEXT') {
        var fsegs = bn.getStyledTextSegments(['fills']);
        for (var fs = 0; fs < fsegs.length; fs++) {
          var nf = bindPaints(fsegs[fs].fills, dk);
          if (nf) bn.setRangeFills(fsegs[fs].start, fsegs[fs].end, nf);
        }
      } else {
        if ('fills' in bn && bn.fills !== figma.mixed) { var f2 = bindPaints(bn.fills, dk); if (f2) bn.fills = f2; }
        if ('strokes' in bn) { var s2 = bindPaints(bn.strokes, dk); if (s2) bn.strokes = s2; }
      }
    } catch (e) {}
  }
  if (darkModeId) {
    for (var dr = 0; dr < roots.length; dr++) {
      if (themeOf[roots[dr].id] !== 'dark') continue;
      try { roots[dr].setExplicitVariableModeForCollection(targetColl, darkModeId); } catch (e) {}
    }
  }

  // ── 1a. Length tokens → FLOAT variables bound to padding, gap, radius, font size ──
  // shortcut: matched by px value (first token with that value wins), not by the
  // var() the property really used; upgrade if the UI starts recording var() sources.
  var tokByPx = {};
  (cssTokens || []).forEach(function (t) {
    if (t && t.px > 0 && !tokByPx[Math.round(t.px * 100)]) tokByPx[Math.round(t.px * 100)] = t.name;
  });
  if (Object.keys(tokByPx).length) {
    var floatVarByName = {};
    var floatLocals = await figma.variables.getLocalVariablesAsync('FLOAT');
    var floatVarFor = function (px) {
      if (typeof px !== 'number' || px <= 0) return null;
      var tn = tokByPx[Math.round(px * 100)];
      if (!tn) return null;
      var vname = cssTokenToVarName(tn);
      if (floatVarByName[vname] !== undefined) return floatVarByName[vname];
      floatVarByName[vname] = null;
      try {
        if (!targetColl) {
          targetColl = collections.filter(function (c) { return c.name === 'HTML Import'; })[0]
            || figma.variables.createVariableCollection('HTML Import');
        }
        var fv = floatLocals.filter(function (x) { return x.variableCollectionId === targetColl.id && x.name === vname; })[0]
          || figma.variables.createVariable(vname, targetColl, 'FLOAT');
        fv.setValueForMode(targetColl.defaultModeId, Math.round(px * 100) / 100);
        floatVarByName[vname] = fv;
        created.variables++;
      } catch (e) { console.warn('[easyHTML] FLOAT variable failed for', vname, e); }
      return floatVarByName[vname];
    };
    var NUM_FIELDS = ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'itemSpacing',
      'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'];
    for (var ni = 0; ni < all.length; ni++) {
      var nn = all[ni];
      if (nn.type === 'TEXT') {
        var tfs = nn.fontSize;
        var tv = tfs !== figma.mixed && nn.characters.length ? floatVarFor(tfs) : null;
        if (tv) { try { nn.setRangeBoundVariable(0, nn.characters.length, 'fontSize', tv); } catch (e) {} }
        continue;
      }
      for (var nf2 = 0; nf2 < NUM_FIELDS.length; nf2++) {
        var fld = NUM_FIELDS[nf2];
        if (!(fld in nn)) continue;
        if (fld === 'itemSpacing' && (!nn.layoutMode || nn.layoutMode === 'NONE')) continue;
        if (fld.indexOf('padding') === 0 && (!nn.layoutMode || nn.layoutMode === 'NONE')) continue;
        var fval = nn[fld];
        if (typeof fval !== 'number' && /Radius$/.test(fld) && typeof nn.cornerRadius === 'number') fval = nn.cornerRadius;
        var fvv = floatVarFor(fval);
        if (fvv) { try { nn.setBoundVariable(fld, fvv); } catch (e) {} }
      }
    }
  }

  // ── 1b. Color styles: reuse local ones, optionally create from variables ──
  var styleByKey = {}, styleByVar = {};
  var localPaint = await figma.getLocalPaintStylesAsync();
  for (var ps = 0; ps < localPaint.length; ps++) {
    var pst = localPaint[ps];
    if (pst.paints.length !== 1 || pst.paints[0].type !== 'SOLID') continue;
    var pp = pst.paints[0];
    if (pp.boundVariables && pp.boundVariables.color) styleByVar[pp.boundVariables.color.id] = styleByVar[pp.boundVariables.color.id] || pst;
    else if ((pp.opacity === undefined || pp.opacity > 0.99)) styleByKey[colorKey(pp.color)] = styleByKey[colorKey(pp.color)] || pst;
  }
  if (extra.colorStyles) {
    Object.keys(varByKey).forEach(function (k) {
      var vr = varByKey[k];
      if (styleByVar[vr.id] || styleByKey[k]) return;
      try {
        var st = figma.createPaintStyle();
        st.name = vr.name;
        st.paints = [figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: usage[k] ? usage[k].color : { r: 0, g: 0, b: 0 } }, 'color', vr)];
        styleByVar[vr.id] = st;
        created.colorStyles++;
      } catch (e) {}
    });
  }
  function styleFor(paints) {
    if (!paints || paints === figma.mixed || paints.length !== 1 || paints[0].type !== 'SOLID') return null;
    var p0 = paints[0];
    // A style carries its own opacity (1): applying it to a translucent paint
    // (e.g. white at 12%) would make the layer opaque.
    if (p0.opacity !== undefined && p0.opacity < 0.99) return null;
    var st = (p0.boundVariables && p0.boundVariables.color && styleByVar[p0.boundVariables.color.id])
      || styleByKey[colorKey(p0.color)] || null;
    // A style from an older import can share the variable but hold another color
    // (white "surface" painted dark text white): only apply a matching one.
    if (st && st.paints[0] && st.paints[0].color && colorKey(st.paints[0].color) !== colorKey(p0.color)) return null;
    return st;
  }
  if (Object.keys(styleByKey).length || Object.keys(styleByVar).length) {
    for (var ci = 0; ci < all.length; ci++) {
      var cn = all[ci];
      try {
        if (cn.type === 'TEXT') {
          var csegs = cn.getStyledTextSegments(['fills']);
          for (var cs2 = 0; cs2 < csegs.length; cs2++) {
            var ts1 = styleFor(csegs[cs2].fills);
            if (ts1) await cn.setRangeFillStyleIdAsync(csegs[cs2].start, csegs[cs2].end, ts1.id);
          }
        } else {
          if ('fills' in cn) { var fs1 = styleFor(cn.fills); if (fs1) await cn.setFillStyleIdAsync(fs1.id); }
          if ('strokes' in cn) { var ss1 = styleFor(cn.strokes); if (ss1) await cn.setStrokeStyleIdAsync(ss1.id); }
        }
      } catch (e) {}
    }
  }

  // ── 2. Typography → Text Styles ─────────────────────────────────────────
  var existingText = {};
  var localTextStyles = await figma.getLocalTextStylesAsync();
  for (var ts = 0; ts < localTextStyles.length; ts++) {
    var lts = localTextStyles[ts];
    existingText[textStyleKey({ fontName: lts.fontName, fontSize: lts.fontSize, lineHeight: lts.lineHeight, letterSpacing: lts.letterSpacing, textCase: lts.textCase })] = lts;
  }
  var styleNames = {};
  for (var ti = 0; ti < all.length; ti++) {
    var tn = all[ti];
    if (tn.type !== 'TEXT') continue;
    var tsegs;
    try { tsegs = tn.getStyledTextSegments(['fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'textCase']); } catch (e) { continue; }
    for (var tj = 0; tj < tsegs.length; tj++) {
      var sg = tsegs[tj];
      var tkey = textStyleKey(sg);
      var style = existingText[tkey];
      if (!style) {
        try {
          style = figma.createTextStyle();
          var sname = (textRole(tn) || sizeBucket(sg.fontSize)) + '/' + Math.round(sg.fontSize) + ' ' + sg.fontName.style;
          var sn = sname, k2 = 2;
          while (styleNames[sn]) sn = sname + ' ' + (k2++);
          styleNames[sn] = true;
          style.name = sn;
          style.fontName = sg.fontName;
          style.fontSize = sg.fontSize;
          style.lineHeight = sg.lineHeight;
          style.letterSpacing = sg.letterSpacing;
          style.textCase = sg.textCase;
          existingText[tkey] = style;
          created.textStyles++;
        } catch (e) { console.warn('[easyHTML] createTextStyle failed:', e); continue; }
      } else {
        styleNames[style.name] = true;
      }
      try { await tn.setRangeTextStyleIdAsync(sg.start, sg.end, style.id); } catch (e) {}
    }
  }

  // ── 3. Shadows / blurs → Effect Styles ──────────────────────────────────
  var existingFx = {};
  var localFx = await figma.getLocalEffectStylesAsync();
  for (var ei = 0; ei < localFx.length; ei++) existingFx[JSON.stringify(localFx[ei].effects)] = localFx[ei];
  var fxCount = 0;
  for (var xi = 0; xi < all.length; xi++) {
    var xn = all[xi];
    if (!('effects' in xn) || !xn.effects.length || xn.effectStyleId) continue;
    var fkey = JSON.stringify(xn.effects);
    var fx = existingFx[fkey];
    if (!fx) {
      try {
        fx = figma.createEffectStyle();
        var FX_NAMES = { DROP_SHADOW: 'Shadow', INNER_SHADOW: 'Inner shadow', LAYER_BLUR: 'Blur', BACKGROUND_BLUR: 'Background blur' };
        fx.name = (FX_NAMES[xn.effects[0].type] || 'Effect') + '/' + (++fxCount);
        fx.effects = xn.effects;
        existingFx[fkey] = fx;
        created.effectStyles++;
      } catch (e) { continue; }
    }
    try { await xn.setEffectStyleIdAsync(fx.id); } catch (e) {}
  }

  return created;
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 8b — IMAGE SOURCE METADATA & RELAUNCH HELPERS
//
// Every image node (and frame with background-image fills) keeps where its
// pixels came from, so "Melhorar importação" can upgrade it later:
//   pluginData 'easyhtml-img' = JSON { src, hiResSrc, baseUrl, scaleMode,
//                                      layers?: [{src, hiResSrc}] }
// `layers` (only when a frame has several image fills) lists one entry per
// IMAGE paint in node.fills order; otherwise the top-level src/hiResSrc
// describe the single IMAGE paint. data: URIs are not stored (size).
// ═══════════════════════════════════════════════════════════════════════════

var IMG_SOURCE_KEY = 'easyhtml-img';

/**
 * Merges one relaunch button into the node's relaunch data. setRelaunchData
 * replaces the whole object, so callers adding other keys (e.g. 'reimport')
 * should use this too to keep every button.
 * @param {BaseNode} node
 * @param {string} key  manifest relaunchButtons command
 * @param {string} desc description shown under the button ('' for none)
 */
function addRelaunch(node, key, desc) {
  if (!node || typeof node.setRelaunchData !== 'function') return;
  try {
    var data = {};
    var prev = node.getRelaunchData ? node.getRelaunchData() : null;
    if (prev) for (var k in prev) if (Object.prototype.hasOwnProperty.call(prev, k)) data[k] = prev[k];
    data[key] = desc || '';
    node.setRelaunchData(data);
  } catch (e) {}
}

/** Base URL of the page being imported (link imports), or null. */
function currentImportBaseUrl() {
  var o = (_session && _session.options) || {};
  if (o.baseUrl) return o.baseUrl;
  return (o.meta && o.meta.url) || null;
}

function storableImageUrl(u) {
  return (typeof u === 'string' && u && !/^data:/i.test(u) && u.length < 4096) ? u : null;
}

/**
 * Stores IMG_SOURCE_KEY on a node and adds the "Importar imagens em alta
 * resolução" relaunch button. Skipped when no entry has a usable URL.
 * @param {SceneNode} node
 * @param {{src:string|null, hiResSrc:string|null}[]} sources
 * @param {string} scaleMode
 */
function tagImageSource(node, sources, scaleMode) {
  var clean = [];
  var useful = false;
  for (var i = 0; i < sources.length; i++) {
    var e = { src: storableImageUrl(sources[i].src), hiResSrc: storableImageUrl(sources[i].hiResSrc) };
    if (e.src || e.hiResSrc) useful = true;
    clean.push(e);
  }
  if (!useful) return;
  var top = clean[clean.length - 1]; // topmost IMAGE paint
  var meta = { src: top.src, hiResSrc: top.hiResSrc, baseUrl: currentImportBaseUrl(), scaleMode: scaleMode || 'FILL' };
  if (clean.length > 1) meta.layers = clean;
  try { node.setPluginData(IMG_SOURCE_KEY, JSON.stringify(meta)); } catch (e2) { return; }
  addRelaunch(node, 'enhance', 'Importar imagens em alta resolução');
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 8b — PROTÓTIPO: OVERFLOW SCROLL & FIXED/STICKY
//
// Consome os campos de IR gerados pela SECTION 18b do ui.html:
//   ir.scroll   { x, y }          → clipsContent + overflowDirection, e o frame
//                                   mantém o tamanho da caixa visível (FIXED no
//                                   eixo rolável) enquanto os filhos mantêm o
//                                   tamanho real.
//   ir.stickPos 'fixed'           → o nó vira filho direto do root (posição
//                                   relativa ao viewport = topo do root), por
//                                   cima, dentro da seção de "fixed children"
//                                   (numberOfFixedChildren).
//   ir.stickPos 'sticky'          → usa node.scrollBehavior = 'STICKY_SCROLLS'
//                                   se o runtime expuser a propriedade (não está
//                                   nas typings oficiais). Senão, quando
//                                   ir.stickPin (sticky que fica grudado do
//                                   início ao fim), vira fixed no scroller
//                                   (com um espaçador no lugar, para não mexer
//                                   no fluxo do auto layout). Os demais sticky
//                                   rolam normalmente (limitação da API).
//
// No Figma, fixed children só têm efeito em frames de topo (soltos na página
// ou dentro de uma Section) ou em frames com overflow scroll.
// ═══════════════════════════════════════════════════════════════════════════

/** Fila de nós com ir.stickPos, preenchida pelos builders e consumida por root. */
var _stickQueue = [];

/** Gancho dos builders: registra um filho com ir.stickPos. @private */
function registerStickNode(node, ir) {
  if (node && ir && ir.stickPos) _stickQueue.push({ node: node, ir: ir });
}

/**
 * Frame com overflow rolável: clip + overflowDirection + tamanho travado.
 * Chamado no fim de buildFrame.
 */
function applyScrollFrame(f, ir) {
  var sc = ir && ir.scroll;
  if (!sc || !(sc.x || sc.y)) return;
  try { f.clipsContent = true; } catch (e) {}
  var dir = (sc.x && sc.y) ? 'BOTH' : (sc.x ? 'HORIZONTAL' : 'VERTICAL');
  try { f.overflowDirection = dir; } catch (e) {}
  lockScrollFrameSize(f, ir);
}

/**
 * Garante que o frame rolável fique com o tamanho da caixa visível nos eixos
 * roláveis: HUG cresceria até o conteúdo e acabaria com a rolagem. FILL é
 * mantido (o tamanho vem do pai, não do conteúdo). Chamado de novo pelo pai
 * auto layout depois de applyFlexChildSizing, que pode ter posto HUG.
 */
function lockScrollFrameSize(f, ir) {
  var sc = ir && ir.scroll;
  if (!sc || !f) return;
  var w = f.width, h = f.height, changed = false;
  if (sc.x) {
    var sh = null;
    try { sh = f.layoutSizingHorizontal; } catch (e) {}
    if (sh !== 'FILL') {
      if (sh === 'HUG') setSizingH(f, 'FIXED');
      w = ir.width; changed = true;
    }
  }
  if (sc.y) {
    var sv = null;
    try { sv = f.layoutSizingVertical; } catch (e) {}
    if (sv !== 'FILL') {
      if (sv === 'HUG') setSizingV(f, 'FIXED');
      h = ir.height; changed = true;
    }
  }
  if (changed) safeResize(f, w, h);
}

/** Tenta a propriedade (não documentada nas typings) scrollBehavior. @private */
function trySetScrollBehavior(node, value) {
  try {
    if (!('scrollBehavior' in node)) return false;
    node.scrollBehavior = value;
    return node.scrollBehavior === value;
  } catch (e) {
    return false;
  }
}

/** True se `node` está dentro de `root` (ou é o próprio root). @private */
function isInside(node, root) {
  for (var p = node; p; p = p.parent) {
    if (p === root) return true;
    if (p.type === 'PAGE' || p.type === 'DOCUMENT') return false;
  }
  return false;
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 12 — HOVER COMPONENTS (protótipo)
//
// O walker (ui.html) anexa `ir.hover = { ir, transition, key }` aos elementos
// (e `ir.states.focus/disabled`, no mesmo formato, para :focus e :disabled)
// que têm regra CSS :hover que muda algo visível. Aqui, depois do build e
// antes de componentizeRepeated:
//   1. o nó Default vira componente (no lugar) e é trocado por uma instância,
//      preservando posição/tamanho/props de auto layout;
//   2. o estado Hover é construído do IR e também vira componente;
//   3. os dois são combinados num component set com a propriedade
//      "State" = Default / Hover;
//   4. a variante Default ganha a reação ON_HOVER (While hovering) →
//      CHANGE_TO Hover, com SMART_ANIMATE (duração/easing da transition CSS)
//      ou instantânea quando não há transition.
// Os component sets ficam numa Section "Hover components" ao lado do import,
// fora dos frames da página. Alvos com o mesmo seletor :hover e a mesma
// estrutura compartilham um único component set (várias instâncias).
// ═══════════════════════════════════════════════════════════════════════════

/** Fila de { node, ir } preenchida em buildFigmaNode para IR com `hover`. */
var _hoverQueue = [];

/** Constrói o nó normalmente e o enfileira para o pass de hover. */
async function buildAndQueueHover(ir) {
  ir._hoverQueued = true;
  var node = await buildFigmaNode(ir);
  if (node && _session && _session.options && _session.options.hover !== false) {
    _hoverQueue.push({ node: node, ir: ir });
  }
  return node;
}

/** Easing do IR ('EASE_OUT' ou {x1,y1,x2,y2}) → Easing do Figma. */
function hoverEasing(e) {
  if (e && typeof e === 'object') {
    return {
      type: 'CUSTOM_CUBIC_BEZIER',
      easingFunctionCubicBezier: {
        x1: safeNumber(e.x1, 0.25), y1: safeNumber(e.y1, 0.1),
        x2: safeNumber(e.x2, 0.25), y2: safeNumber(e.y2, 1),
      },
    };
  }
  if (e === 'EASE_IN' || e === 'EASE_OUT' || e === 'EASE_IN_AND_OUT' || e === 'LINEAR') return { type: e };
  return { type: 'EASE_IN_AND_OUT' };
}

/** transition do IR → Transition do Figma (null = mudança instantânea). */
function hoverTransition(t) {
  if (!t) return null;
  var d = safeNumber(t.duration, 0);
  if (!(d > 0)) return null;
  return { type: 'SMART_ANIMATE', easing: hoverEasing(t.easing), duration: Math.min(10, d) };
}

/** Tira props de "filho de auto layout" que não fazem sentido dentro do set. */
function resetVariantChildProps(comp) {
  try { comp.layoutPositioning = 'AUTO'; } catch (e) {}
  try { comp.layoutGrow = 0; } catch (e) {}
  try { comp.layoutAlign = 'INHERIT'; } catch (e) {}
}

function isInsideComponentSet(node) {
  var p = node.parent;
  while (p && p.type !== 'PAGE') {
    if (p.type === 'COMPONENT_SET') return true;
    p = p.parent;
  }
  return false;
}

/** Frame rolável mais próximo acima de `node` (até o root). @private */
function nearestScrollFrame(node, root) {
  for (var p = node.parent; p && p !== root; p = p.parent) {
    var od = 'NONE';
    try { od = p.overflowDirection || 'NONE'; } catch (e) {}
    if (od !== 'NONE') return p;
  }
  return root;
}

/**
 * Move `node` para o fim de `target` (seção de fixed children), mantendo a
 * posição visual. Se o nó estava no fluxo de um auto layout, deixa um
 * espaçador transparente do mesmo tamanho no lugar.
 * @private
 */
function pinNodeToFrame(node, target) {
  var parent = node.parent;
  var nt = node.absoluteTransform;
  var tt = target.absoluteTransform;
  var relX = nt[0][2] - tt[0][2];
  var relY = nt[1][2] - tt[1][2];
  var w = node.width, h = node.height;

  var inFlow = false;
  try {
    inFlow = parent && parent.layoutMode && parent.layoutMode !== 'NONE'
      && node.layoutPositioning !== 'ABSOLUTE';
  } catch (e) {}

  if (inFlow) {
    var sp = figma.createFrame();
    sp.name  = (node.name || 'sticky') + ' (espaço)';
    sp.fills = [];
    try { sp.clipsContent = false; } catch (e) {}
    safeResize(sp, w, h);
    parent.insertChild(parent.children.indexOf(node), sp);
    var sh = 'FIXED', sv = 'FIXED';
    try { sh = node.layoutSizingHorizontal; } catch (e) {}
    try { sv = node.layoutSizingVertical; } catch (e) {}
    setSizingH(sp, sh === 'FILL' ? 'FILL' : 'FIXED');
    setSizingV(sp, sv === 'FILL' ? 'FILL' : 'FIXED');
    try { sp.layoutGrow  = node.layoutGrow;  } catch (e) {}
    try { sp.layoutAlign = node.layoutAlign; } catch (e) {}
  }

  target.appendChild(node);
  if (target.layoutMode && target.layoutMode !== 'NONE') {
    try { node.layoutPositioning = 'ABSOLUTE'; } catch (e) {}
  }
  if (node.type !== 'TEXT' && (Math.abs(node.width - w) > 0.5 || Math.abs(node.height - h) > 0.5)) {
    safeResize(node, w, h);
  }
  node.x = Math.round(safeNumber(relX, 0));
  node.y = Math.round(safeNumber(relY, 0));
}

/**
 * Pós-processamento de um root recém-construído: aplica fixed/sticky aos nós
 * registrados durante o build. Chamado no import-end para cada root.
 * @param {FrameNode|null} root
 * @returns {{fixed:number, sticky:number, stickyAsFixed:number, stickyIgnored:number}}
 */
function applyScrollBehaviors(root) {
  var queue = _stickQueue;
  _stickQueue = [];
  var stats = { fixed: 0, sticky: 0, stickyAsFixed: 0, stickyIgnored: 0 };
  if (!root || !queue.length) return stats;

  var pins = [];
  for (var i = 0; i < queue.length; i++) {
    var it = queue[i];
    if (!it.node || it.node.removed || !isInside(it.node, root) || it.node === root) continue;
    if (it.ir.stickPos === 'fixed') {
      pins.push({ node: it.node, ir: it.ir, target: root });
    } else if (it.ir.stickPos === 'sticky') {
      if (trySetScrollBehavior(it.node, 'STICKY_SCROLLS')) { stats.sticky++; continue; }
      if (it.ir.stickPin) {
        pins.push({ node: it.node, ir: it.ir, target: nearestScrollFrame(it.node, root), sticky: true });
      } else {
        stats.stickyIgnored++;
        try { it.node.setPluginData('easyhtml.stickPos', 'sticky'); } catch (e) {}
      }
    }
  }

  // Só o ancestral mais externo é movido (o descendente vai junto).
  var pinnedIds = {};
  for (var a = 0; a < pins.length; a++) pinnedIds[pins[a].node.id] = true;
  pins = pins.filter(function (p) {
    for (var q = p.node.parent; q && q !== root; q = q.parent) {
      if (pinnedIds[q.id]) return false;
    }
    return true;
  });

  // Ordem estável por z-index: o maior fica por cima.
  pins.forEach(function (p, idx) { p.order = idx; });
  pins.sort(function (a, b) {
    var za = (a.ir._flex && a.ir._flex.zIndex) || 0;
    var zb = (b.ir._flex && b.ir._flex.zIndex) || 0;
    return (za - zb) || (a.order - b.order);
  });

  var perTarget = [];
  for (var k = 0; k < pins.length; k++) {
    var p = pins[k];
    try {
      pinNodeToFrame(p.node, p.target);
    } catch (e) {
      console.warn('[easyHTML] Falha ao fixar "' + (p.node.name || '?') + '":', e);
      continue;
    }
    var entry = null;
    for (var t = 0; t < perTarget.length; t++) if (perTarget[t].frame === p.target) entry = perTarget[t];
    if (!entry) {
      var prev = 0;
      try { prev = p.target.numberOfFixedChildren || 0; } catch (e) {}
      entry = { frame: p.target, count: prev };
      perTarget.push(entry);
    }
    entry.count++;
    if (p.sticky) stats.stickyAsFixed++; else stats.fixed++;
  }
  for (var m = 0; m < perTarget.length; m++) {
    try {
      perTarget[m].frame.numberOfFixedChildren = Math.min(perTarget[m].count, perTarget[m].frame.children.length);
    } catch (e) {
      console.warn('[easyHTML] numberOfFixedChildren falhou:', e);
    }
  }

  console.log('[easyHTML] scroll behaviors:', JSON.stringify(stats));
  return stats;
}


/** Section ao lado do import que recebe os component sets de hover. */
function createHoverSection(target) {
  var sec = figma.createSection();
  sec.name = 'Hover components';
  figma.currentPage.appendChild(sec);
  sec.x = Math.round(target.x + target.width + 200);
  sec.y = Math.round(target.y);
  // Remembered on the import so a re-import can drop the old section.
  try { target.setPluginData('easyhtml-hover-section', sec.id); } catch (e) {}
  return sec;
}

function layoutHoverSection(sec, sets) {
  var PAD = 80, GAP = 64, y = PAD, maxW = 0;
  for (var i = 0; i < sets.length; i++) {
    sets[i].x = PAD;
    sets[i].y = y;
    y += sets[i].height + GAP;
    maxW = Math.max(maxW, sets[i].width);
  }
  try { sec.resizeWithoutConstraints(Math.max(400, maxW + PAD * 2), Math.max(200, y - GAP + PAD)); } catch (e) {}
}

/** Visual padrão de component set do Figma (contorno roxo tracejado). */
function styleComponentSet(set) {
  try {
    set.layoutMode = 'HORIZONTAL';
    set.primaryAxisSizingMode = 'AUTO';
    set.counterAxisSizingMode = 'AUTO';
    set.counterAxisAlignItems = 'MIN';
    set.itemSpacing = 40;
    set.paddingTop = set.paddingRight = set.paddingBottom = set.paddingLeft = 20;
  } catch (e) {}
  try {
    set.fills = [];
    set.strokes = [{ type: 'SOLID', color: { r: 0x97 / 255, g: 0x47 / 255, b: 1 } }];
    set.strokeWeight = 1;
    set.dashPattern = [10, 5];
    set.cornerRadius = 5;
  } catch (e) {}
}

/**
 * Transforma um nó com hover em: instância (no lugar) + component set
 * Default/Hover (na section). Retorna { set, main } ou null.
 */
async function makeHoverComponentSet(node, ir, section) {
  var parent = node.parent;
  if (!parent) return null;

  // Estados extras (Hover, Focus, Disabled): construídos do IR capturado pelo
  // walker. Os frames deles não entram no pass de componentes repetidos
  // (filtro isInsideComponentSet).
  var extra = [];
  var st = ir.states || {};
  var defs = [['Hover', ir.hover], ['Focus', st.focus], ['Disabled', st.disabled]];
  try {
    for (var d = 0; d < defs.length; d++) {
      if (!defs[d][1] || !defs[d][1].ir) continue;
      var sn = await buildFigmaNode(defs[d][1].ir);
      if (!sn) continue;
      section.appendChild(sn);
      sn.name = node.name; // mesmo nome de camada (Smart Animate casa por nome)
      extra.push({ label: defs[d][0], node: sn });
    }
  } catch (e) { extra.forEach(function (x) { x.node.remove(); }); throw e; }
  if (!extra.length) return null;

  var defComp;
  try {
    // Marcas de link de protótipo (pluginData) do subtree, para a instância.
    var protoMarks = flattenTree(node).map(function (n) {
      var m = {};
      ['protoHref', 'protoAnchor', 'anchorId', IMG_SOURCE_KEY].forEach(function (k) {
        try { var v = n.getPluginData(k); if (v) m[k] = v; } catch (e) {}
      });
      return m;
    });
    defComp = figma.createComponentFromNode(node);   // fica no lugar de `node`
  } catch (e) { extra.forEach(function (x) { x.node.remove(); }); throw e; }
  var inst = defComp.createInstance();
  flattenTree(inst).forEach(function (n, i) {
    var m = protoMarks[i] || {};
    Object.keys(m).forEach(function (k) { try { n.setPluginData(k, m[k]); } catch (e) {} });
  });
  parent.insertChild(parent.children.indexOf(defComp), inst);
  copyLayoutChildProps(defComp, inst);
  inst.name = defComp.name;

  section.appendChild(defComp);
  resetVariantChildProps(defComp);
  defComp.name = 'State=Default';
  var comps = [defComp];
  var hovComp = null;
  extra.forEach(function (x) {
    var c = figma.createComponentFromNode(x.node);
    resetVariantChildProps(c);
    c.name = 'State=' + x.label;
    if (x.label === 'Hover') hovComp = c;
    comps.push(c);
  });

  var set = figma.combineAsVariants(comps, section);
  var hrole = '';
  try { hrole = defComp.getPluginData('easyhtml-role'); } catch (e) {}
  set.name = hrole || inst.name;
  styleComponentSet(set);

  if (hovComp) {
    try {
      await defComp.setReactionsAsync([{
        trigger: { type: 'ON_HOVER' },
        actions: [{
          type: 'NODE',
          destinationId: hovComp.id,
          navigation: 'CHANGE_TO',
          transition: hoverTransition(ir.hover.transition),
        }],
      }]);
    } catch (e) { console.warn('[easyHTML] hover reaction failed:', e); }
  }
  return { set: set, main: defComp };
}

/**
 * Pass de hover. `target` é o nó colocado na página (usado para posicionar
 * a section). Processa do mais profundo para o mais raso: um botão com hover
 * dentro de um card com hover vira instância antes do card virar componente.
 */
async function buildHoverComponents(target) {
  var queue = _hoverQueue.filter(function (q) { return q.node && !q.node.removed; });
  _hoverQueue = [];
  if (!queue.length) return { sets: 0, instances: 0 };
  queue.sort(function (a, b) { return nodeDepth(b.node) - nodeDepth(a.node); });

  var section = createHoverSection(target);
  var byKey = {};
  var sets = [];
  var instances = 0;

  for (var i = 0; i < queue.length; i++) {
    var q = queue[i];
    if (q.node.removed || !q.node.parent || isInsideComponentSet(q.node)) continue;
    var h = q.ir.hover || {};
    var key = (h.key || '') + '|' + irSignature(q.ir) + '|' + (h.ir ? irSignature(h.ir) : '') + '|' + JSON.stringify(h.transition || null);
    var qs = q.ir.states || {};
    ['focus', 'disabled'].forEach(function (k) { if (qs[k]) key += '|' + k + ':' + (qs[k].key || '') + ':' + irSignature(qs[k].ir); });
    try {
      // Mesmo seletor + mesma estrutura → reaproveita o component set.
      if (byKey[key] && await replaceWithInstance(q.node, byKey[key].main)) { instances++; continue; }
      var res = await makeHoverComponentSet(q.node, q.ir, section);
      if (!res) continue;
      if (!byKey[key]) byKey[key] = res;
      sets.push(res.set);
      instances++;
    } catch (e) {
      console.warn('[easyHTML] hover component failed for "' + (q.ir.name || '?') + '":', e);
    }
  }

  if (!sets.length) { section.remove(); return { sets: 0, instances: 0 }; }
  layoutHoverSection(section, sets);
  return { sets: sets.length, instances: instances };
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 9 — MASTER CONTAINER
//
// When the import yields multiple root frames, they're wrapped in a horizontal
// Auto Layout frame so the Figma canvas remains organized. Single-root imports
// skip this wrapper.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Wraps multiple root frames in a horizontal Auto Layout container.
 * @param {FrameNode[]} frames
 * @returns {FrameNode}
 */
function createMasterContainer(frames) {
  var master                   = figma.createFrame();
  master.name                  = 'Slides';
  master.fills                 = [];
  master.layoutMode            = 'HORIZONTAL';
  master.itemSpacing           = 24;
  master.primaryAxisSizingMode = 'AUTO';
  master.counterAxisSizingMode = 'AUTO';
  master.paddingTop            = 0;
  master.paddingRight          = 0;
  master.paddingBottom         = 0;
  master.paddingLeft           = 0;

  for (var i = 0; i < frames.length; i++) {
    master.appendChild(frames[i]);
    setSizingH(frames[i], 'FIXED');
    setSizingV(frames[i], 'FIXED');
  }

  return master;
}

// ═══════════════════════════════════════════════════════════════════════════
// SECTION 12 — PROTOTYPE LINKS (sections, anchors, links between pages)
//
// Multi-viewport imports are placed in a Section (frames side by side) so
// every root stays a top-level prototype screen. After the build:
//   1. Every root remembers where it came from (pluginData `sourceUrl` +
//      `viewport`), so later imports can link to it.
//   2. Same-page anchors (`<a href="#id">`) → ON_CLICK · Scroll to the target.
//   3. Links whose URL matches a root on the current page with the SAME
//      viewport → ON_CLICK · Navigate to that frame. Unresolved links keep
//      their URL (pluginData `protoHref`) and are wired when the destination
//      page is imported later.
//   4. The first frame of each viewport becomes a flow starting point.
// Link nodes are tagged at build time through a thin wrapper around
// buildFigmaNode (see bottom of this section).
// ═══════════════════════════════════════════════════════════════════════════

var PROTO_SECTION_GAP = 100;
var PROTO_SECTION_PAD = 80;

/** Root node id → { sourceUrl, viewport } of the import in progress. */
var _protoRootIRs = {};

/**
 * Places several root frames side by side inside a Section.
 * @param {FrameNode[]} frames
 * @returns {SectionNode|FrameNode}
 */
function protoCreateSection(frames) {
  var section;
  try { section = figma.createSection(); }
  catch (e) { return createMasterContainer(frames); } // very old API: keep the legacy wrapper
  var first = frames[0];
  var nm = (first && first.name) || 'Página';
  section.name = nm.split(' — ')[0] || nm;
  var x = PROTO_SECTION_PAD, maxH = 0;
  for (var i = 0; i < frames.length; i++) {
    var f = frames[i];
    section.appendChild(f);
    f.x = x;
    f.y = PROTO_SECTION_PAD;
    x += f.width + PROTO_SECTION_GAP;
    maxH = Math.max(maxH, f.height);
  }
  var w = x - PROTO_SECTION_GAP + PROTO_SECTION_PAD;
  var h = maxH + PROTO_SECTION_PAD * 2;
  try { section.resizeWithoutConstraints(Math.max(1, w), Math.max(1, h)); } catch (e) {}
  return section;
}

/**
 * Canonical form of a URL for page matching: no hash, no default port, no
 * "www.", http ≡ https, no trailing slash, "/index.html" ≡ "/".
 * @param {string} href
 * @returns {string} '' when the value is not an http(s) URL
 */
function protoNormUrl(href) {
  if (!href || typeof href !== 'string') return '';
  var m = /^(https?):\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?/i.exec(href.trim());
  if (!m) return '';
  var host = m[2].toLowerCase().replace(/^www\./, '').replace(/:(80|443)$/, '');
  var path = m[3] || '';
  try { path = decodeURI(path); } catch (e) {}
  path = path.replace(/\/(index|default)\.(html?|php|aspx?)$/i, '/').replace(/\/+$/, '');
  var query = m[4] && m[4] !== '?' ? m[4] : '';
  return host + path + query;
}

function protoKey(url, viewport) {
  var u = protoNormUrl(url);
  return u ? u + '|' + (viewport || 'desktop') : '';
}

/** Tags a freshly built node with the link/anchor info its IR carries. */
function protoTagNode(ir, node) {
  if (!node || !ir || typeof node.setPluginData !== 'function') return;
  try {
    if (ir.anchorId) node.setPluginData('anchorId', String(ir.anchorId));
    var pl = ir.protoLink;
    if (!pl) return;
    if (pl.anchor) node.setPluginData('protoAnchor', String(pl.anchor));
    if (pl.href && protoNormUrl(pl.href)) node.setPluginData('protoHref', pl.href);
  } catch (e) {}
}

/**
 * Components hook (replaceWithInstance): copies the link tags of the
 * original subtree onto the matching instance layers.
 */
function protoCarryOver(srcList, dstList) {
  var keys = ['protoHref', 'protoAnchor', 'anchorId', IMG_SOURCE_KEY];
  for (var i = 0; i < srcList.length && i < dstList.length; i++) {
    for (var k = 0; k < keys.length; k++) {
      try {
        var v = srcList[i].getPluginData(keys[k]);
        if (v) dstList[i].setPluginData(keys[k], v);
      } catch (e) {}
    }
  }
}

function protoIsInInstance(node) {
  var p = node.parent;
  while (p && p.type !== 'PAGE' && p.type !== 'DOCUMENT') {
    if (p.type === 'INSTANCE' || p.type === 'COMPONENT') return true;
    p = p.parent;
  }
  return false;
}

function protoNavigate(destId) {
  return [{
    trigger: { type: 'ON_CLICK' },
    actions: [{ type: 'NODE', destinationId: destId, navigation: 'NAVIGATE', transition: null }],
  }];
}

function protoScrollTo(destId) {
  return [{
    trigger: { type: 'ON_CLICK' },
    actions: [{
      type: 'NODE', destinationId: destId, navigation: 'SCROLL_TO',
      transition: { type: 'SCROLL_ANIMATE', easing: { type: 'EASE_OUT' }, duration: 0.3 },
    }],
  }];
}

async function protoSetReactions(node, reactions) {
  // Mantém as reações que não são de clique (ex.: ON_HOVER herdado de um
  // componente de hover): trocar `reactions` numa instância substitui tudo.
  try {
    var keep = (node.reactions || []).filter(function (r) {
      return !(r && r.trigger && r.trigger.type === 'ON_CLICK');
    });
    reactions = keep.concat(reactions);
  } catch (e) {}
  try { await node.setReactionsAsync(reactions); return true; }
  catch (e) { console.warn('[easyHTML] setReactionsAsync failed:', e); return false; }
}

/** Nearest ancestor (or self) that is an imported root (has `viewport`). */
function protoRootOf(node) {
  var n = node;
  while (n && n.type !== 'PAGE' && n.type !== 'DOCUMENT') {
    try { if (n.getPluginData('viewport')) return n; } catch (e) {}
    n = n.parent;
  }
  return null;
}

/** Nodes of `root` (root included) carrying any of the given pluginData keys. */
function protoFindTagged(root, keys) {
  var out = [];
  try { if (keys.some(function (k) { return root.getPluginData(k); })) out.push(root); } catch (e) {}
  try {
    if ('findAllWithCriteria' in root) out = out.concat(root.findAllWithCriteria({ pluginData: { keys: keys } }));
  } catch (e) {
    try { out = out.concat(root.findAll(function (n) { return keys.some(function (k) { return n.getPluginData(k); }); })); } catch (e2) {}
  }
  return out;
}

/**
 * Post-build pass over the new root frames (their IR comes from
 * _protoRootIRs). Returns { anchors, links, pending, resolvedOld }.
 */
async function applyPrototypeLinks(created, opts) {
  var res = { anchors: 0, links: 0, pending: 0, resolvedOld: 0 };
  opts = opts || {};

  // 1. Remember each root's page + viewport (always: future imports may link).
  var newRoots = [];
  for (var i = 0; i < created.length; i++) {
    var root = created[i];
    if (!root || root.removed) continue;
    var rir = _protoRootIRs[root.id] || {};
    try {
      root.setPluginData('viewport', String(rir.viewport || 'desktop'));
      if (rir.sourceUrl) root.setPluginData('sourceUrl', String(rir.sourceUrl));
    } catch (e) {}
    newRoots.push(root);
  }
  _protoRootIRs = {};
  if (!opts.protoLinks) return res;

  // Destination index: url|viewport → root frame. New roots take precedence
  // over older imports of the same page.
  var index = {};
  var newIds = {};
  newRoots.forEach(function (r) {
    newIds[r.id] = true;
    var k = protoKey(r.getPluginData('sourceUrl'), r.getPluginData('viewport'));
    if (k && !index[k]) index[k] = r;
  });
  var oldRoots = [];
  try {
    oldRoots = figma.currentPage.findAllWithCriteria({ types: ['FRAME'], pluginData: { keys: ['sourceUrl'] } });
  } catch (e) {}
  oldRoots.forEach(function (r) {
    if (newIds[r.id]) return;
    var k = protoKey(r.getPluginData('sourceUrl'), r.getPluginData('viewport'));
    if (k && !index[k]) index[k] = r;
  });

  // 2 + 3. Links inside the new roots.
  var seen = {};
  for (var ri = 0; ri < newRoots.length; ri++) {
    var nr = newRoots[ri];
    var vp = nr.getPluginData('viewport');
    var tagged = protoFindTagged(nr, ['protoHref', 'protoAnchor', 'anchorId']);
    var targets = {};
    tagged.forEach(function (n) {
      var a = n.getPluginData('anchorId');
      if (a && !targets[a]) targets[a] = n;
    });
    for (var ti = 0; ti < tagged.length; ti++) {
      var node = tagged[ti];
      if (seen[node.id]) continue;
      seen[node.id] = true;
      var anchor = node.getPluginData('protoAnchor');
      var href   = node.getPluginData('protoHref');
      if (!anchor && !href) continue;
      try { node.setPluginData('protoVp', vp); } catch (e) {}

      if (anchor && targets[anchor] && targets[anchor] !== node) {
        if (await protoSetReactions(node, protoScrollTo(targets[anchor].id))) res.anchors++;
        continue;
      }
      var dest = href ? index[protoKey(href, vp)] : null;
      if (dest && dest !== nr) {
        if (await protoSetReactions(node, protoNavigate(dest.id))) {
          try { node.setPluginData('protoDest', dest.id); } catch (e) {}
          res.links++;
        }
        continue;
      }
      // Unresolved (or self-link): don't inherit a main component's link.
      if (protoIsInInstance(node) && node.reactions && node.reactions.length) await protoSetReactions(node, []);
      if (href && !dest) res.pending++;
    }
  }

  // 3b. Older links waiting for one of the pages imported now.
  var newKeys = {};
  newRoots.forEach(function (r) {
    var k = protoKey(r.getPluginData('sourceUrl'), r.getPluginData('viewport'));
    if (k) newKeys[k] = r;
  });
  if (Object.keys(newKeys).length) {
    var waiting = [];
    try { waiting = figma.currentPage.findAllWithCriteria({ pluginData: { keys: ['protoHref'] } }); } catch (e) {}
    for (var wi = 0; wi < waiting.length; wi++) {
      var wn = waiting[wi];
      if (seen[wn.id]) continue;
      // Layers of hover main components (outside any imported page) would
      // pass a wrong destination on to every instance: skip them.
      var wr = protoRootOf(wn);
      if (!wr) continue;
      var wvp = wn.getPluginData('protoVp') || wr.getPluginData('viewport') || 'desktop';
      var target = newKeys[protoKey(wn.getPluginData('protoHref'), wvp)];
      if (!target || protoRootOf(wn) === target) continue;
      // Only links still waiting: no reaction yet, or their old destination is gone.
      var hasReactions = wn.reactions && wn.reactions.length > 0;
      if (hasReactions) {
        var prev = wn.getPluginData('protoDest');
        if (!prev) continue;
        var prevNode = null;
        try { prevNode = await figma.getNodeByIdAsync(prev); } catch (e) {}
        if (prevNode && !prevNode.removed) continue;
      }
      if (await protoSetReactions(wn, protoNavigate(target.id))) {
        try { wn.setPluginData('protoDest', target.id); } catch (e) {}
        res.resolvedOld++;
      }
    }
  }

  // 4. Flow starting point: first frame of each viewport of this import.
  if (opts.protoFlowStart !== false) {
    try {
      var flows = (figma.currentPage.flowStartingPoints || []).slice();
      var have = {};
      flows.forEach(function (f) { have[f.nodeId] = true; });
      var vpDone = {};
      var changed = false;
      newRoots.forEach(function (r) {
        var v = r.getPluginData('viewport');
        if (vpDone[v]) return;
        vpDone[v] = true;
        if (have[r.id]) return;
        flows.push({ nodeId: r.id, name: r.name });
        changed = true;
      });
      if (changed) figma.currentPage.flowStartingPoints = flows;
    } catch (e) { console.warn('[easyHTML] flowStartingPoints failed:', e); }
  }
  return res;
}

// buildFigmaNode wrapper: tags link / anchor-target nodes as they are built.
// Kept outside the dispatcher so the other passes stay untouched.
var _protoBuildBase = buildFigmaNode;
buildFigmaNode = async function (ir) {
  var node = await _protoBuildBase(ir);
  if (ir && ir.isRoot && node) _protoRootIRs[node.id] = {
    sourceUrl: ir.sourceUrl,
    // Tema entra na chave: a versão escura só liga com a versão escura.
    viewport: (ir.viewport || 'desktop') + (ir.theme && ir.theme !== 'auto' ? '-' + ir.theme : ''),
  };
  if (ir && (ir.protoLink || ir.anchorId)) protoTagNode(ir, node);
  return node;
};



// ═══════════════════════════════════════════════════════════════════════════
// SECTION 10 — PLUGIN HANDLER (MAIN ENTRY POINT)
// ═══════════════════════════════════════════════════════════════════════════

let _session = null;
var SETTINGS_KEY = 'easyhtml-settings-v1';
// pluginData key on the top imported node (frame/section): JSON describing
// where the import came from ({ kind:'url'|'html', url, viewports, mode, ... }).
var SOURCE_KEY = 'easyhtml-source';
var SECTION_PADDING = 80;
let _imageMapSession = {};

// ── Re-import: relaunch button "Re-importar" ─────────────────────────────
// manifest.json declares relaunchButtons [{ command:'reimport' }]. The top
// imported node gets setRelaunchData({ reimport }) so Figma shows the button
// in the properties panel; clicking it runs the plugin with
// figma.command === 'reimport' (normal launches have figma.command === '').
var _launchReimportSent = false;

/** Stores the import source on the node + sets the relaunch button. */
function storeSourceMeta(node, meta) {
  var stored = meta;
  try {
    node.setPluginData(SOURCE_KEY, JSON.stringify(meta));
  } catch (e) {
    // Too big for pluginData (embedded HTML): keep the rest of the metadata.
    stored = Object.assign({}, meta);
    delete stored.html;
    try { node.setPluginData(SOURCE_KEY, JSON.stringify(stored)); } catch (e2) { return; }
  }
  var desc;
  if (stored.kind === 'url' && stored.url) {
    desc = 'Importa de novo a partir de ' + stored.url;
  } else if (stored.html) {
    desc = 'Importa de novo a partir do HTML colado';
  } else {
    desc = 'HTML grande demais para guardar: re-importar pede o arquivo original';
  }
  if (desc.length > 120) desc = desc.slice(0, 119) + '…';
  try { addRelaunch(node, 'reimport', desc); } catch (e) {}
}

/** Reads SOURCE_KEY on node; returns the parsed meta or null. */
function readSourceMeta(node) {
  try {
    var raw = node.getPluginData(SOURCE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

/** node or its nearest ancestor carrying SOURCE_KEY → { node, meta } | null. */
function findSourceNode(node) {
  for (var n = node; n && n.type !== 'PAGE' && n.type !== 'DOCUMENT'; n = n.parent) {
    var meta = readSourceMeta(n);
    if (meta) return { node: n, meta: meta };
  }
  return null;
}

function postReimportRequest(node, meta, auto) {
  figma.ui.postMessage({
    type: 'reimport', meta: meta, nodeId: node.id,
    nodeType: node.type, name: node.name, auto: !!auto,
  });
}

/** Tells the UI whether the selection belongs to an import; no HTML is sent. */
function postSelectionSource() {
  var sel = figma.currentPage.selection;
  var found = sel.length === 1 ? findSourceNode(sel[0]) : null;
  var info = null;
  if (found) {
    info = {
      nodeId: found.node.id, name: found.node.name, nodeType: found.node.type,
      kind: found.meta.kind, url: found.meta.url || null, hasHtml: !!found.meta.html,
    };
  }
  figma.ui.postMessage({ type: 'selection-source', info: info });
}
figma.on('selectionchange', postSelectionSource);

/**
 * Puts `target` where the node `oldId` was (same parent, same index, same
 * x/y) and removes the old node. Returns true when it replaced something.
 */
async function replaceOldNode(target, oldId) {
  var old = null;
  try { old = await figma.getNodeByIdAsync(oldId); } catch (e) {}
  if (!old || old.removed || old === target || !old.parent) return false;
  var parent = old.parent;
  var idx = parent.children.indexOf(old);
  var x = old.x, y = old.y;
  if (target.type !== 'SECTION' && old.type !== 'SECTION') target.name = old.name;
  parent.insertChild(Math.max(0, idx), target);
  target.x = x;
  target.y = y;
  var oldHover = '';
  try { oldHover = old.getPluginData('easyhtml-hover-section'); } catch (e) {}
  old.remove();
  if (oldHover) {
    try { var hs = await figma.getNodeByIdAsync(oldHover); if (hs && !hs.removed) hs.remove(); } catch (e) {}
  }
  return true;
}

// Import messages are handled strictly one after another: a second
// import from a re-import, bulk page or MCP job must not replace _session while an earlier
// import-end is still awaiting fonts or images.
var _importQueue = Promise.resolve();
figma.ui.onmessage = function (msg) {
  if (msg && typeof msg.type === 'string' && /^import-/.test(msg.type)) {
    _importQueue = _importQueue.then(function () { return handleUiMessage(msg); })
      .catch(function (e) { console.error('[easyHTML] import message failed:', e); });
    return _importQueue;
  }
  return handleUiMessage(msg);
};

async function handleUiMessage(msg) {

  if (msg.type === 'import-start') {
    _session = { chunks: [], receivedImages: 0, options: {} };
    _imageMapSession = {};
    _sigNodes = {}; _variantOf = {};
    _hoverQueue = [];
    _stickQueue = [];
    return;
  }

  if (msg.type === 'import-options') {
    if (_session) _session.options = msg.options || {};
    return;
  }

  if (msg.type === 'check-fonts') {
    await loadAvailableFonts();
    var fams = msg.families || [];
    var missing = [];
    for (var cf = 0; cf < fams.length; cf++) {
      var name = cleanFamily(fams[cf]);
      if (!name || GENERIC_FAMILIES[name.toLowerCase()] || availableFamily(name)) continue;
      var sug = resolveFontName(name, 400, 'normal', msg.stacks && msg.stacks[name] ? msg.stacks[name] : [name]);
      missing.push({ family: name, suggestion: sug.family });
    }
    figma.ui.postMessage({
      type: 'font-check',
      missing: missing,
      families: Object.keys(_availFonts || {}).map(function (k) { return _availFonts[k].family; }).sort(),
    });
    return;
  }

  if (msg.type === 'get-settings') {
    _uiReady = true;
    try {
      var saved = await figma.clientStorage.getAsync(SETTINGS_KEY);
      figma.ui.postMessage({ type: 'settings', settings: saved || null });
      if (_pendingQuickUrl) {
        figma.ui.postMessage({ type: 'quick-import-url', url: _pendingQuickUrl });
        _pendingQuickUrl = null;
      }
    } catch (e) {}
    // The UI asks for settings once, right after it loads: a safe moment to
    // tell it about the selection and, when launched from the relaunch
    // button, to start the re-import; settings arrive first, so the UI can
    // restore them afterwards.
    postSelectionSource();
    if (figma.command === 'reimport' && !_launchReimportSent) {
      _launchReimportSent = true;
      var found = findSourceNode(figma.currentPage.selection[0]);
      if (found) {
        postReimportRequest(found.node, found.meta, true);
      } else {
        figma.notify('Selecione um frame importado pelo easyHTML para re-importar.');
      }
    }
    return;
  }

  if (msg.type === 'reimport-request') {
    var reqNode = null;
    try { reqNode = msg.nodeId ? await figma.getNodeByIdAsync(msg.nodeId) : null; } catch (e) {}
    var reqFound = findSourceNode(reqNode || figma.currentPage.selection[0]);
    if (reqFound) postReimportRequest(reqFound.node, reqFound.meta, false);
    else figma.ui.postMessage({ type: 'reimport-unavailable' });
    return;
  }

  if (msg.type === 'save-settings') {
    try { await figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings || {}); } catch (e) {}
    return;
  }

  if (msg.type === 'import-root') {
    if (!_session) return;
    _session.chunks[msg.index] = msg.chunk;
    return;
  }

  if (msg.type === 'import-images') {
    if (!_session) return;
    const images = msg.images || {};
    const keys = Object.keys(images);
    for (let ki = 0; ki < keys.length; ki++) {
      const refId = keys[ki];
      try {
        const imgObj = figma.createImage(images[refId]);
        _imageMapSession[refId] = imgObj.hash;
      } catch (e) {}
      _session.receivedImages++;
    }
    return;
  }

  if (msg.type === 'import-end') {
    if (!_session) return;
    let roots;
    try {
      roots = JSON.parse(_session.chunks.join(''));
      _session.chunks = null; // the IR can be tens of MB: free it now
    } catch(e) {
      figma.notify('Failed to parse JSON chunks');
      figma.ui.postMessage({ type: 'error', text: 'Falha ao ler os dados da importação.' });
      return;
    }
    
    try {
      var total   = roots.length;
      var created = [];
      var createdThemes = {};

      // ── Progress: font loading ────────────────────────────────────────────
      figma.ui.postMessage({ type: 'status', text: 'Carregando fontes\u2026', i: 0, total: 1 });

      // Baseline fonts required before any createText() call.
      // Cache is only set inside the try block — a failed load must NOT be
      // marked as cached, or ensureFont would skip the load and later text
      // property mutations would throw "font not loaded".
      try { await figma.loadFontAsync({ family: 'Inter',            style: 'Regular' }); _fontCache['Inter\x00Regular']            = true; } catch (e) {}
      try { await figma.loadFontAsync({ family: 'DM Serif Display', style: 'Regular' }); _fontCache['DM Serif Display\x00Regular'] = true; } catch (e) {}
      try { await figma.loadFontAsync({ family: 'DM Serif Display', style: 'Italic'  }); _fontCache['DM Serif Display\x00Italic']  = true; } catch (e) {}

      // Font resolution: what Figma has installed + the user's mapping.
      await loadAvailableFonts();
      _fontSubstitutions = {};
      _ensureMemo = {};
      _fontFailed = {};
      _fontMap = {};
      var fm = (_session.options && _session.options.fontMap) || {};
      Object.keys(fm).forEach(function (k) { if (fm[k]) _fontMap[k.toLowerCase()] = fm[k]; });

      // Pre-scan: collect every (family, weight, fontStyle) triple.
      var seenFonts = {};
      for (var r = 0; r < roots.length; r++) collectFontsFromIR(roots[r], seenFonts);

      var fontKeys = Object.keys(seenFonts);
      for (var fi = 0; fi < fontKeys.length; fi++) {
        var fd = seenFonts[fontKeys[fi]];
        await ensureFont(fd.family, fd.weight, fd.fontStyle, fd.stack);
      }

      // ── Build each root frame with per-root error boundary ────────────────
      for (var i = 0; i < total; i++) {
        figma.ui.postMessage({
          type:  'status',
          text:  'Criando frame ' + (i + 1) + ' de ' + total + '\u2026',
          i:     i,
          total: total,
        });

        try {
          var n = await buildFigmaNode(roots[i]);
          applyScrollBehaviors(n);
          if (!n) continue;
          n.name = roots[i].name || ('Frame ' + (i + 1));
          createdThemes[n.id] = roots[i].theme || 'auto';
          created.push(n);
        } catch (rootErr) {
          console.error('[easyHTML] Failed to build root ' + (i + 1) + ':', rootErr);
        }
      }

      if (!created.length) {
        figma.ui.postMessage({ type: 'done', count: 0, nodeId: null });
        return;
      }

      // Place result on canvas.
      var target;
      if (created.length === 1) {
        target = created[0];
        figma.currentPage.appendChild(target);
      } else {
        target = protoCreateSection(created); // SECTION 12: Section instead of the 'Slides' wrapper
        figma.currentPage.appendChild(target);
      }
      // Place next to existing content instead of on top of it.
      var maxX = 0;
      var others = figma.currentPage.children;
      for (var oi = 0; oi < others.length; oi++) {
        if (others[oi] === target) continue;
        maxX = Math.max(maxX, others[oi].x + others[oi].width + 100);
      }
      target.x = Math.round(maxX);
      target.y = 0;

      // ── Section wrapper + source metadata (bulk import, re-import) ─────
      var opts0 = _session.options || {};
      if (opts0.section && target.type === 'SECTION') {
        // Already a Section (several viewports/themes): just name it.
        target.name = opts0.sectionName || target.name;
      } else if (opts0.section) {
        try {
          var section = figma.createSection();
          section.name = opts0.sectionName || target.name;
          figma.currentPage.appendChild(section);
          section.x = target.x;
          section.y = target.y;
          section.appendChild(target);
          target.x = SECTION_PADDING;
          target.y = SECTION_PADDING;
          section.resizeWithoutConstraints(target.width + SECTION_PADDING * 2, target.height + SECTION_PADDING * 2);
          target = section;
        } catch (e) { console.warn('[easyHTML] section wrap failed:', e); }
      }
      if (opts0.meta) storeSourceMeta(target, opts0.meta);

      // ── Re-import: take the old node's place, then drop it ────────────
      // Only reached once the new node was built, so a failed
      // re-import never destroys the previous version.
      var replaced = false;
      if (opts0.replaceNodeId) {
        try { replaced = await replaceOldNode(target, opts0.replaceNodeId); }
        catch (e) { console.warn('[easyHTML] replace failed:', e); }
      }
      addRelaunch(target, 'enhance', 'Baixar as imagens desta importação em alta resolução');

      // ── Design-system pass ────────────────────────────────────────────
      var opts = _session.options || {};
      var summary = { components: 0, instances: 0, variables: 0, textStyles: 0, effectStyles: 0, reused: 0 };
      if (opts.hover !== false && _hoverQueue.length) {
        figma.ui.postMessage({ type: 'status', text: 'Criando componentes de hover\u2026', i: total, total: total });
        try { var hres = await buildHoverComponents(target); summary.hoverSets = hres.sets; } catch (e) { console.warn('[easyHTML] hover pass failed:', e); }
      }
      if (opts.components) {
        figma.ui.postMessage({ type: 'status', text: 'Criando componentes\u2026', i: total, total: total });
        try {
          var cres = await componentizeRepeated();
          summary.components = cres.components;
          summary.instances  = cres.instances;
        } catch (e) { console.warn('[easyHTML] components pass failed:', e); }
      }
      if (opts.tokens) {
        figma.ui.postMessage({ type: 'status', text: 'Criando vari\u00e1veis e estilos\u2026', i: total, total: total });
        try {
          var tokRoots = created.map(function (c) { return c.removed ? null : c; }).filter(Boolean);
          // Hover main components live in their own Section, outside the roots.
          try {
            var hsId = target.getPluginData('easyhtml-hover-section');
            var hsNode = hsId ? await figma.getNodeByIdAsync(hsId) : null;
            if (hsNode && !hsNode.removed) tokRoots.push(hsNode);
          } catch (e) {}
          var tres = await applyTokens(tokRoots, opts.cssTokens,
            { themes: createdThemes, colorStyles: !!opts.colorStyles, libraryVars: opts.libraryVars !== false, reimport: !!opts.replaceNodeId });
          summary.colorStyles  = tres.colorStyles;
          summary.darkMode     = tres.darkMode;
          summary.darkModeError = tres.darkModeError;
          summary.variables    = tres.variables;
          summary.textStyles   = tres.textStyles;
          summary.effectStyles = tres.effectStyles;
          summary.reused       = tres.reused;
          summary.libraryVars  = tres.libraryVars;
        } catch (e) { console.warn('[easyHTML] tokens pass failed:', e); }
      }

      // ── Prototype links (SECTION 12) ───────────────────────────────────
      try {
        var pres = await applyPrototypeLinks(created, opts);
        summary.protoLinks = pres.anchors + pres.links + pres.resolvedOld;
      } catch (e) { console.warn('[easyHTML] prototype links pass failed:', e); }

      figma.currentPage.selection = [target];
      figma.viewport.scrollAndZoomIntoView([target]);
      if (replaced) figma.notify('Re-importado');
      summary.fontSubstitutions = _fontSubstitutions;
      figma.ui.postMessage({ type: 'done', count: created.length, summary: summary, nodeId: target.id, replaced: replaced });
      // Free per-import state (IR references can be large).
      _sigNodes = {}; _variantOf = {}; _hoverQueue = []; _stickQueue = [];

    } catch (err) {
      figma.ui.postMessage({
        type: 'error',
        text: err && err.message ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === 'close') figma.closePlugin();
}


// ═══════════════════════════════════════════════════════════════════════════
// SECTION 11 — ENHANCE IMPORT: relaunch command 'enhance'
//
// "Melhorar importação" on an imported frame/section, or "Importar imagens em
// alta resolução" on an image layer (same command, different description).
// Flow:
//   1. startEnhance collects nodes under the selection carrying
//      IMG_SOURCE_KEY and waits for the UI handshake ('enhance-ready').
//   2. The UI fetches hiResSrc (else src again, via fetchImageBytes and the
//      CORS proxy) and posts 'enhance-image' per item, then 'enhance-done'.
//   3. applyEnhancedImage swaps only the IMAGE paint's imageHash (scaleMode,
//      imageTransform, filters kept) when the new image is larger.
// Self-contained: uses its own figma.ui.on('message') listener so it never
// interleaves with the import handler above.
// ═══════════════════════════════════════════════════════════════════════════

var _enhance = null;        // { items, byKey, closeWhenDone, sent, chain, counts }
var _enhanceUiReady = false;

/** Nodes under (and including) `roots` that carry IMG_SOURCE_KEY. */
function findImageSourceNodes(roots) {
  var out = [];
  var seen = {};
  function add(n) {
    if (!n || seen[n.id]) return;
    seen[n.id] = true;
    var raw = '';
    try { raw = n.getPluginData(IMG_SOURCE_KEY); } catch (e) {}
    if (raw) out.push(n);
  }
  for (var i = 0; i < roots.length; i++) {
    var r = roots[i];
    add(r);
    if (!('findAll' in r)) continue;
    var found = null;
    try { found = r.findAllWithCriteria({ pluginData: { keys: [IMG_SOURCE_KEY] } }); } catch (e) { found = null; }
    if (!found) {
      try { found = r.findAll(function (n) { return !!n.getPluginData(IMG_SOURCE_KEY); }); } catch (e2) { found = []; }
    }
    for (var j = 0; j < found.length; j++) add(found[j]);
  }
  return out;
}

/** Flattens the stored metadata into one request per IMAGE paint. */
function enhanceItemsFor(nodes) {
  var items = [];
  for (var i = 0; i < nodes.length; i++) {
    var meta;
    try { meta = JSON.parse(nodes[i].getPluginData(IMG_SOURCE_KEY)); } catch (e) { continue; }
    if (!meta) continue;
    var layers = (meta.layers && meta.layers.length) ? meta.layers : [{ src: meta.src, hiResSrc: meta.hiResSrc }];
    for (var k = 0; k < layers.length; k++) {
      if (!layers[k].src && !layers[k].hiResSrc) continue;
      items.push({
        nodeId: nodes[i].id, layer: k,
        src: layers[k].src || null, hiResSrc: layers[k].hiResSrc || null,
        baseUrl: meta.baseUrl || null, scaleMode: meta.scaleMode || 'FILL',
        layerCount: layers.length,
      });
    }
  }
  return items;
}

function finishEnhance(text) {
  var st = _enhance;
  _enhance = null;
  figma.ui.postMessage({ type: 'enhance-finished' });
  if (st && st.closeWhenDone) {
    figma.closePlugin(text);
  } else {
    figma.notify(text);
    try { figma.ui.resize(520, 640); } catch (e) {}
  }
}

function sendEnhanceRequest() {
  if (!_enhance || _enhance.sent || !_enhanceUiReady) return;
  _enhance.sent = true;
  figma.ui.postMessage({ type: 'enhance-start', items: _enhance.items, settings: _enhance.settings });
}

/**
 * Starts "Melhorar importação" on the current selection.
 * @param {boolean} closeWhenDone  true when the plugin was launched only for this
 */
async function startEnhance(closeWhenDone) {
  var sel = figma.currentPage.selection;
  if (!sel.length) {
    var t0 = 'Selecione uma importação ou uma imagem para melhorar.';
    if (closeWhenDone) figma.closePlugin(t0); else figma.notify(t0);
    return;
  }
  var items = enhanceItemsFor(findImageSourceNodes(sel));
  if (!items.length) {
    var t1 = 'Nenhuma imagem importada pelo plugin na seleção.';
    if (closeWhenDone) figma.closePlugin(t1); else figma.notify(t1);
    return;
  }
  var settings = null;
  try { settings = await figma.clientStorage.getAsync(SETTINGS_KEY); } catch (e) {}
  var byKey = {};
  for (var i = 0; i < items.length; i++) byKey[items[i].nodeId + ':' + items[i].layer] = items[i];
  _enhance = {
    items: items, byKey: byKey, settings: settings || null,
    closeWhenDone: !!closeWhenDone, sent: false,
    chain: Promise.resolve(),
    counts: { upgraded: 0, unchanged: 0, failed: 0 },
  };
  try { figma.ui.resize(300, 140); } catch (e) {}
  sendEnhanceRequest();
}

/** Applies one fetched image to its node. Returns 'upgraded'|'unchanged'|'failed'. */
async function applyEnhancedImage(msg) {
  var item = _enhance && _enhance.byKey[msg.nodeId + ':' + (msg.layer || 0)];
  if (!item || !msg.bytes || !msg.bytes.length) return 'failed';
  var node = null;
  try { node = await figma.getNodeByIdAsync(msg.nodeId); } catch (e) {}
  if (!node || !('fills' in node) || node.fills === figma.mixed) return 'failed';

  var image;
  try { image = figma.createImage(msg.bytes); } catch (e) { return 'failed'; }

  var fills = node.fills.slice();
  var imageIdx = [];
  for (var i = 0; i < fills.length; i++) if (fills[i].type === 'IMAGE') imageIdx.push(i);
  // Map by position only while the node still has the recorded number of
  // image paints (the user may have edited fills since the import).
  var idx = imageIdx.length === item.layerCount ? imageIdx[item.layer] : undefined;

  if (idx === undefined) {
    // <img> whose bytes failed at import: replace the grey placeholder.
    var isPlaceholder = item.layerCount === 1 && imageIdx.length === 0
      && (fills.length === 0 || (fills.length === 1 && fills[0].type === 'SOLID'));
    if (!isPlaceholder) return 'unchanged';
    try {
      node.fills = [{ type: 'IMAGE', imageHash: image.hash, scaleMode: item.scaleMode || 'FILL' }];
      return 'upgraded';
    } catch (e) { return 'failed'; }
  }

  var oldHash = fills[idx].imageHash;
  if (oldHash === image.hash) return 'unchanged';
  // Only swap when the new image has more pixels than the current one.
  try {
    var old = oldHash ? figma.getImageByHash(oldHash) : null;
    if (old) {
      var os = await old.getSizeAsync();
      var ns = await image.getSizeAsync();
      if (ns.width * ns.height <= os.width * os.height) return 'unchanged';
    }
  } catch (e) { /* size unknown: replace anyway */ }

  var paint = JSON.parse(JSON.stringify(fills[idx]));
  paint.imageHash = image.hash;
  fills[idx] = paint;
  try { node.fills = fills; } catch (e) { return 'failed'; }
  return 'upgraded';
}

figma.ui.on('message', function (msg) {
  if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('enhance-') !== 0) return;

  if (msg.type === 'enhance-ready') {
    _enhanceUiReady = true;
    sendEnhanceRequest();
    return;
  }

  if (msg.type === 'enhance-image') {
    var st = _enhance;
    if (!st) return;
    st.chain = st.chain.then(function () {
      return applyEnhancedImage(msg).then(function (res) {
        st.counts[res] = (st.counts[res] || 0) + 1;
      }, function () { st.counts.failed++; });
    });
    return;
  }

  if (msg.type === 'enhance-done') {
    var st2 = _enhance;
    if (!st2) return;
    st2.chain.then(function () {
      var c = st2.counts;
      finishEnhance('Imagens: ' + c.upgraded + ' melhorada(s), ' + c.unchanged + ' sem mudança, ' + c.failed + ' com falha.');
    });
  }
});

if (figma.command === 'enhance') startEnhance(true);
// ═══════════════════════ END SECTION 11 — ENHANCE IMPORT ═══════════════════
