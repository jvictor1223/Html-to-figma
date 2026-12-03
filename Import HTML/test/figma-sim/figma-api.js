'use strict';
/*
 * Strict simulator of the Figma Plugin API (the subset code.js uses).
 *
 * Every rule marked [real] was measured against a real Figma file through the
 * Figma MCP (use_figma) on 2026-12-02; the message text is the one Figma gave.
 * Rules marked [docs] come from the Plugin API documentation.
 *
 * The plugin wraps most API writes in try/catch, so a rejected write does not
 * crash the import: it silently drops a fill, a stroke, a text style... To
 * make those losses visible, every rejection is recorded in `sim.rejections`
 * (with the plugin call site) even when the plugin catches it.
 */

const MIXED = Symbol('figma.mixed');

function createFigmaSim(opts = {}) {
  const sim = {
    rejections: [],      // { op, message, node, where }
    warnings: [],
    uiOut: [],           // messages code.js posted to the UI
    notifications: [],
    closed: false,
    images: new Map(),   // hash → { bytes, width, height }
    clientStorage: Object.assign({}, opts.clientStorage || {}),
  };
  const planModes = opts.planModesPerCollection || 1;           // Starter plan
  const availableFonts = opts.fonts || DEFAULT_FONTS;
  const fontSet = new Set(availableFonts.map(f => f.family + '\u0000' + f.style));
  const loadedFonts = new Set();
  let idSeq = 1;
  const byId = new Map();

  function where() {
    const lim = Error.stackTraceLimit; Error.stackTraceLimit = 60;
    const st = (new Error().stack || '').split('\n');
    Error.stackTraceLimit = lim;
    const line = st.find(l => /code\.js:\d/.test(l));
    return line ? line.trim().replace(/^at\s+/, '') : '';
  }
  function reject(op, message, node) {
    const err = new Error('in ' + op + ': ' + message);
    sim.rejections.push({ op, message, node: node ? node.type + ' "' + String(node._p.name).slice(0, 40) + '"' : '', where: where() });
    throw err;
  }

  // ── value validators ──────────────────────────────────────────────────────
  const isNum = v => typeof v === 'number' && !Number.isNaN(v);
  function num(op, v, { min = -Infinity, max = Infinity, int = false, path = '' } = {}, node) {
    if (typeof v !== 'number') reject(op, 'Expected number, received ' + (v === null ? 'null' : typeof v) + (path ? ' at ' + path : ''), node);
    if (Number.isNaN(v)) reject(op, 'Expected number, received NaN' + (path ? ' at ' + path : ''), node);
    if (!Number.isFinite(v)) reject(op, 'Expected finite number' + (path ? ' at ' + path : ''), node);
    if (int && Math.round(v) !== v) reject(op, 'Expected int, received number' + (path ? ' at ' + path : ''), node);
    if (v < min) reject(op, 'Too small: expected number to be >=' + min + (path ? ' at ' + path : ''), node);
    if (v > max) reject(op, 'Too big: expected number to be <=' + max + (path ? ' at ' + path : ''), node);
    return v;
  }
  function onlyKeys(op, obj, allowed, path, node) {
    if (!obj || typeof obj !== 'object') reject(op, 'Expected object at ' + path, node);
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) reject(op, 'Unrecognized key: "' + k + '" at ' + path, node);
  }
  function enumv(op, v, list, node) {
    if (!list.includes(v)) reject(op, 'Invalid enum value "' + v + '", expected one of ' + list.join('|'), node);
    return v;
  }
  const BLEND = ['PASS_THROUGH', 'NORMAL', 'DARKEN', 'MULTIPLY', 'LINEAR_BURN', 'COLOR_BURN', 'LIGHTEN', 'SCREEN', 'LINEAR_DODGE', 'COLOR_DODGE', 'OVERLAY', 'SOFT_LIGHT', 'HARD_LIGHT', 'DIFFERENCE', 'EXCLUSION', 'HUE', 'SATURATION', 'COLOR', 'LUMINOSITY'];
  function color(op, c, path, needA, node) {
    onlyKeys(op, c, ['r', 'g', 'b', 'a'], path, node);
    for (const ch of ['r', 'g', 'b']) num(op, c[ch], { min: 0, max: 1, path: path + '.' + ch }, node);
    if (needA && c.a === undefined) reject(op, 'Required value missing at ' + path + '.a', node);   // [real]
    if (c.a !== undefined) num(op, c.a, { min: 0, max: 1, path: path + '.a' }, node);
  }
  function paints(op, list, node) {
    if (!Array.isArray(list)) reject(op, 'Expected array, received ' + (list === null ? 'null' : typeof list), node);
    list.forEach((p, i) => {
      const path = '[' + i + ']';
      if (!p || typeof p !== 'object') reject(op, 'Expected object at ' + path, node);
      const common = ['type', 'visible', 'opacity', 'blendMode', 'boundVariables'];
      if (p.opacity !== undefined) num(op, p.opacity, { min: 0, max: 1, path: path + '.opacity' }, node); // [real]
      if (p.blendMode !== undefined) enumv(op, p.blendMode, BLEND, node);
      if (p.type === 'SOLID') {
        onlyKeys(op, p, common.concat(['color']), path, node);
        color(op, p.color, path + '.color', false, node);                                              // [real] a tolerated
      } else if (/^GRADIENT_(LINEAR|RADIAL|ANGULAR|DIAMOND)$/.test(p.type)) {
        onlyKeys(op, p, common.concat(['gradientTransform', 'gradientStops']), path, node);
        const t = p.gradientTransform;
        if (!Array.isArray(t) || t.length !== 2 || t.some(r => !Array.isArray(r) || r.length !== 3)) reject(op, 'gradientTransform must be a 2x3 matrix at ' + path, node);
        t.forEach((r, ri) => r.forEach((v, ci) => num(op, v, { path: path + '.gradientTransform[' + ri + '][' + ci + ']' }, node)));
        if (!Array.isArray(p.gradientStops) || p.gradientStops.length < 1) reject(op, 'gradientStops required at ' + path, node);
        p.gradientStops.forEach((s, si) => {
          onlyKeys(op, s, ['position', 'color', 'boundVariables'], path + '.gradientStops[' + si + ']', node);
          num(op, s.position, { min: 0, max: 1, path: path + '.gradientStops[' + si + '].position' }, node); // [real]
          color(op, s.color, path + '.gradientStops[' + si + '].color', true, node);                       // [real]
        });
      } else if (p.type === 'IMAGE') {
        onlyKeys(op, p, common.concat(['imageHash', 'scaleMode', 'imageTransform', 'scalingFactor', 'rotation', 'filters']), path, node);
        enumv(op, p.scaleMode, ['FILL', 'FIT', 'CROP', 'TILE'], node);
        if (p.imageTransform !== undefined) {                                                              // [docs] 2x3, used with CROP
          const t = p.imageTransform;
          if (!Array.isArray(t) || t.length !== 2 || t.some(r => !Array.isArray(r) || r.length !== 3)) reject(op, 'imageTransform must be a 2x3 matrix at ' + path, node);
          t.forEach((r, ri) => r.forEach((v, ci) => num(op, v, { path: path + '.imageTransform[' + ri + '][' + ci + ']' }, node)));
        }
        if (p.imageHash !== null && !sim.images.has(p.imageHash)) reject(op, 'Invalid SHA1 hash', node);  // [real]
      } else {
        reject(op, 'Invalid paint type ' + JSON.stringify(p.type) + ' at ' + path, node);
      }
    });
    return list.map(p => freeze(clone(p)));
  }
  function effects(op, list, node) {
    if (!Array.isArray(list)) reject(op, 'Expected array', node);
    list.forEach((e, i) => {
      const path = '[' + i + ']';
      if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
        onlyKeys(op, e, ['type', 'color', 'offset', 'radius', 'spread', 'visible', 'blendMode', 'showShadowBehindNode', 'boundVariables'], path, node);
        for (const k of ['color', 'offset', 'radius', 'visible', 'blendMode']) if (e[k] === undefined) reject(op, 'Required value missing at ' + path + '.' + k, node); // [real]
        color(op, e.color, path + '.color', true, node);
        num(op, e.offset.x, { path: path + '.offset.x' }, node); num(op, e.offset.y, { path: path + '.offset.y' }, node);
        num(op, e.radius, { min: 0, path: path + '.radius' }, node);                                     // [real]
        if (e.spread !== undefined) num(op, e.spread, { path: path + '.spread' }, node);
        enumv(op, e.blendMode, BLEND, node);
      } else if (e.type === 'LAYER_BLUR' || e.type === 'BACKGROUND_BLUR') {
        onlyKeys(op, e, ['type', 'radius', 'visible', 'blurType', 'boundVariables'], path, node);
        num(op, e.radius, { min: 0, path: path + '.radius' }, node);
        if (typeof e.visible !== 'boolean') reject(op, 'Required value missing at ' + path + '.visible', node);
      } else reject(op, 'Invalid effect type ' + JSON.stringify(e.type), node);
    });
    return list.map(e => freeze(clone(e)));
  }
  function clone(v) { return v === undefined ? v : JSON.parse(JSON.stringify(v)); }
  function freeze(o) { return Object.freeze(o); }

  // ── fonts ─────────────────────────────────────────────────────────────────
  const fontKey = f => f.family + '\u0000' + f.style;
  function requireLoaded(op, node, fonts) {
    for (const f of fonts) if (!loadedFonts.has(fontKey(f))) reject(op, 'Cannot write to node with unloaded font "' + f.family + ' ' + f.style + '". Please call figma.loadFontAsync({ family: "' + f.family + '", style: "' + f.style + '" }) and await the returned promise first.', node); // [docs]
  }

  // ── nodes ─────────────────────────────────────────────────────────────────
  const FRAMEISH = ['FRAME', 'COMPONENT', 'INSTANCE', 'COMPONENT_SET'];
  const isAL = n => n && FRAMEISH.includes(n.type) && n._p.layoutMode && n._p.layoutMode !== 'NONE';
  const CONTAINERS = ['FRAME', 'COMPONENT', 'INSTANCE', 'COMPONENT_SET', 'SECTION', 'PAGE', 'GROUP', 'DOCUMENT'];

  class Node {
    constructor(type, props) {
      this.type = type;
      this.id = '1:' + (idSeq++);
      this._p = Object.assign({
        name: type === 'TEXT' ? '' : type.charAt(0) + type.slice(1).toLowerCase(),
        x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, visible: true, blendMode: 'PASS_THROUGH',
        fills: [], strokes: [], strokeWeight: 1, strokeAlign: 'INSIDE', effects: [], cornerRadius: 0,
        layoutGrow: 0, layoutAlign: 'INHERIT', layoutPositioning: 'AUTO',
        layoutSizingHorizontal: 'FIXED', layoutSizingVertical: 'FIXED',
        reactions: [], description: '', effectStyleId: '', fillStyleId: '', strokeStyleId: '',
      }, props || {});
      this._plugin = {};
      this._shared = {};
      this._relaunch = {};
      this._children = CONTAINERS.includes(type) ? [] : null;
      this._parent = null;
      this._removed = false;
      byId.set(this.id, this);
    }
  }

  // property table: name → { get, set } ; set receives (node, value, op)
  const P = {};
  const simple = (name, check) => { P[name] = { get: n => n._p[name], set: (n, v, op) => { n._p[name] = check ? check(n, v, op) : v; } }; };
  simple('name', (n, v) => String(v));
  simple('visible', (n, v) => !!v);
  simple('locked', (n, v) => !!v);
  simple('description', (n, v, op) => { if (!['COMPONENT', 'COMPONENT_SET', 'INSTANCE'].includes(n.type)) reject(op, 'no such property', n); return String(v); });
  simple('x', (n, v, op) => num(op, v, {}, n));
  simple('y', (n, v, op) => num(op, v, {}, n));
  simple('rotation', (n, v, op) => { num(op, v, {}, n); let r = ((v + 180) % 360 + 360) % 360 - 180; return r; });   // [real] normalised
  simple('opacity', (n, v, op) => num(op, v, { min: 0, max: 1 }, n));                                            // [real]
  simple('blendMode', (n, v, op) => enumv(op, v, BLEND, n));
  simple('fills', (n, v, op) => { if (n.type === 'TEXT') requireLoaded(op, n, textFonts(n)); return paints(op, v, n); });
  simple('strokes', (n, v, op) => paints(op, v, n));
  simple('strokeWeight', (n, v, op) => num(op, v, { min: 0 }, n));                                              // [real]
  for (const s of ['Top', 'Right', 'Bottom', 'Left']) simple('stroke' + s + 'Weight', (n, v, op) => { if (n.type === 'TEXT') reject(op, 'no such property', n); return num(op, v, { min: 0 }, n); });
  simple('strokeAlign', (n, v, op) => enumv(op, v, ['INSIDE', 'OUTSIDE', 'CENTER'], n));
  simple('dashPattern', (n, v, op) => { (v || []).forEach(x => num(op, x, { min: 0 }, n)); return v.slice(); });
  simple('effects', (n, v, op) => effects(op, v, n));
  simple('strokeCap', (n, v, op) => { if (n.type === 'TEXT') reject(op, 'no such property', n); return enumv(op, v, ['NONE', 'ROUND', 'SQUARE', 'ARROW_LINES', 'ARROW_EQUILATERAL'], n); });
  simple('cornerRadius', (n, v, op) => { if (n.type === 'TEXT') reject(op, 'no such property', n); return num(op, v, { min: 0 }, n); }); // [real]
  for (const c of ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius']) simple(c, (n, v, op) => num(op, v, { min: 0 }, n));
  simple('clipsContent', (n, v, op) => { if (!FRAMEISH.includes(n.type)) reject(op, 'no such property', n); return !!v; });
  simple('layoutMode', (n, v, op) => enumv(op, v, ['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID'], n));
  simple('primaryAxisSizingMode', (n, v, op) => enumv(op, v, ['FIXED', 'AUTO'], n));
  simple('counterAxisSizingMode', (n, v, op) => enumv(op, v, ['FIXED', 'AUTO'], n));
  for (const s of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) simple(s, (n, v, op) => num(op, v, { min: 0 }, n)); // [real]
  simple('itemSpacing', (n, v, op) => num(op, v, {}, n));                                                         // [real] negative ok
  simple('counterAxisSpacing', (n, v, op) => num(op, v, {}, n));
  simple('primaryAxisAlignItems', (n, v, op) => enumv(op, v, ['MIN', 'MAX', 'CENTER', 'SPACE_BETWEEN'], n));
  simple('counterAxisAlignItems', (n, v, op) => {
    enumv(op, v, ['MIN', 'MAX', 'CENTER', 'BASELINE'], n);
    if (v === 'BASELINE' && n._p.layoutMode !== 'HORIZONTAL') reject(op, 'counterAxisAlignItems = BASELINE can only be set when layoutMode === HORIZONTAL', n); // [real]
    return v;
  });
  simple('layoutWrap', (n, v, op) => enumv(op, v, ['NO_WRAP', 'WRAP'], n));
  simple('itemReverseZIndex', (n, v) => !!v);
  simple('strokesIncludedInLayout', (n, v) => !!v);
  for (const s of ['minWidth', 'maxWidth', 'minHeight', 'maxHeight']) simple(s, (n, v, op) => {
    if (!isAL(n) && !isAL(n._parent)) reject(op, 'Can only set ' + s + ' on auto layout nodes and their children', n); // [real]
    return v === null ? null : num(op, v, { min: 0 }, n);
  });
  simple('layoutGrow', (n, v, op) => num(op, v, { min: 0, int: true }, n));                                       // [real] int
  simple('layoutAlign', (n, v, op) => enumv(op, v, ['MIN', 'CENTER', 'MAX', 'STRETCH', 'INHERIT'], n));
  simple('layoutPositioning', (n, v, op) => {
    enumv(op, v, ['AUTO', 'ABSOLUTE'], n);
    if (v === 'ABSOLUTE' && !isAL(n._parent)) reject(op, 'Can only set layoutPositioning = ABSOLUTE if the parent node has layoutMode !== NONE', n); // [real]
    return v;
  });
  for (const axis of ['Horizontal', 'Vertical']) simple('layoutSizing' + axis, (n, v, op) => {
    enumv(op, v, ['FIXED', 'HUG', 'FILL'], n);
    if (v === 'FIXED') return v;
    if (v === 'HUG' && !(isAL(n) || n.type === 'TEXT' || isAL(n._parent))) reject(op, 'node must be an auto-layout frame or a child of an auto-layout frame', n); // [real]
    if (v === 'HUG' && n.type !== 'TEXT' && !isAL(n)) reject(op, 'HUG is only valid on auto-layout frames and text', n);
    if (v === 'FILL' && !isAL(n._parent)) reject(op, 'node must be an auto-layout frame or a child of an auto-layout frame', n); // [real]
    return v;
  });
  // grid auto layout [docs: plugin-typings GridLayoutMixin / GridChildrenMixin]
  const needGrid = (op, n) => { if (n._p.layoutMode !== 'GRID') reject(op, 'Grid properties require layoutMode === GRID', n); };
  for (const s of ['gridRowCount', 'gridColumnCount']) simple(s, (n, v, op) => { needGrid(op, n); return num(op, v, { min: 1, int: true }, n); });
  for (const s of ['gridRowGap', 'gridColumnGap']) simple(s, (n, v, op) => { needGrid(op, n); return num(op, v, { min: 0 }, n); });
  for (const [s, cnt] of [['gridRowSizes', 'gridRowCount'], ['gridColumnSizes', 'gridColumnCount']]) simple(s, (n, v, op) => {
    needGrid(op, n);
    if (!Array.isArray(v) || v.length !== (n._p[cnt] || 1)) reject(op, s + ' length must equal ' + cnt, n);
    return v.map((t, i) => {
      onlyKeys(op, t, ['type', 'value'], '[' + i + ']', n); enumv(op, t.type, ['FLEX', 'FIXED', 'HUG'], n);
      if (t.type === 'FIXED') num(op, t.value, { min: 0, path: '[' + i + '].value' }, n);
      return { type: t.type, value: t.value };
    });
  });
  function gridCheck(op, parent, child, g) {
    if (!parent || parent._p.layoutMode !== 'GRID') reject(op, 'node must be a child of a grid auto-layout frame', child);
    if (g.r + g.rs > (parent._p.gridRowCount || 1) || g.c + g.cs > (parent._p.gridColumnCount || 1)) reject(op, 'grid index out of bounds', child);
    for (const o of parent._children) {
      if (o === child || !o._grid) continue;
      const q = o._grid;
      if (g.r < q.r + q.rs && q.r < g.r + g.rs && g.c < q.c + q.cs && q.c < g.c + g.cs) reject(op, 'grid cell is occupied by another node', child);
    }
  }
  for (const [s, k] of [['gridRowSpan', 'rs'], ['gridColumnSpan', 'cs']]) P[s] = { get: n => (n._grid ? n._grid[k] : 1), set: (n, v, op) => {
    num(op, v, { min: 1, int: true }, n);
    const g = Object.assign({ r: 0, c: 0, rs: 1, cs: 1 }, n._grid, { [k]: v });
    gridCheck(op, n._parent, n, g); n._grid = g;
  } };
  simple('overflowDirection', (n, v, op) => enumv(op, v, ['NONE', 'HORIZONTAL', 'VERTICAL', 'BOTH'], n));
  simple('numberOfFixedChildren', (n, v, op) => {
    num(op, v, { min: 0, int: true }, n);
    if (v > n._children.length) reject(op, 'numberOfFixedChildren must be <= the number of children in the node', n); // [real]
    return v;
  });
  simple('reactions', (n, v) => { sim.warnings.push('node.reactions setter is deprecated with documentAccess dynamic-page; use setReactionsAsync'); return v; });
  simple('exportSettings');
  simple('constraints');
  P.width = { get: n => n._p.width };
  P.height = { get: n => n._p.height };
  P.parent = { get: n => n._parent };
  P.removed = { get: n => n._removed };
  P.children = { get: n => n._children ? n._children.slice() : undefined };
  P.absoluteTransform = { get: n => { let x = 0, y = 0; for (let p = n; p && p.type !== 'PAGE'; p = p._parent) { x += p._p.x; y += p._p.y; } return [[1, 0, x], [0, 1, y]]; } };
  P.effectStyleId = { get: n => n._p.effectStyleId };
  P.fillStyleId = { get: n => n._p.fillStyleId };
  P.mainComponent = { get: n => n._main || null };
  P.scrollBehavior = undefined;

  // text properties
  function textFonts(n) {
    const set = new Map();
    for (const r of n._runs) set.set(fontKey(r.fontName), r.fontName);
    if (!n._runs.length) set.set(fontKey(n._p.fontName), n._p.fontName);
    return Array.from(set.values());
  }
  const TEXT_PROPS = ['characters', 'fontName', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlignHorizontal', 'textAlignVertical', 'textAutoResize', 'textTruncation', 'maxLines', 'textCase', 'textDecoration', 'paragraphSpacing'];
  function runStyle(n, key) {
    if (!n._runs.length) return n._p[key];
    const v0 = JSON.stringify(n._runs[0][key]);
    return n._runs.every(r => JSON.stringify(r[key]) === v0) ? n._runs[0][key] : MIXED;
  }
  function setAllRuns(n, key, v) { n._p[key] = v; n._runs.forEach(r => { r[key] = v; }); }
  function lineHeightV(op, v, n) {
    if (v.unit === 'AUTO') { onlyKeys(op, v, ['unit'], '', n); return { unit: 'AUTO' }; }                       // [real]
    onlyKeys(op, v, ['unit', 'value'], '', n); enumv(op, v.unit, ['PIXELS', 'PERCENT'], n); num(op, v.value, { path: '.value' }, n);
    return { unit: v.unit, value: v.value };
  }
  function letterSpacingV(op, v, n) {
    onlyKeys(op, v, ['unit', 'value'], '', n); enumv(op, v.unit, ['PIXELS', 'PERCENT'], n); num(op, v.value, { path: '.value' }, n); // [real]
    return { unit: v.unit, value: v.value };
  }
  P.characters = { get: n => n._chars, set: (n, v, op) => {
    requireLoaded(op, n, textFonts(n));
    v = String(v).replace(/[\u2028\u0000\uFEFF]/g, '');                                                         // [real] stripped
    const base = n._runs[0] || n._p;
    n._chars = v;
    n._runs = v.length ? [{ start: 0, end: v.length, fontName: base.fontName, fontSize: base.fontSize, fills: base.fills, lineHeight: base.lineHeight, letterSpacing: base.letterSpacing, textCase: base.textCase, textDecoration: base.textDecoration, hyperlink: null, textStyleId: '', fillStyleId: '' }] : [];
  } };
  P.fontName = { get: n => runStyle(n, 'fontName'), set: (n, v, op) => {
    onlyKeys(op, v, ['family', 'style'], '', n);
    requireLoaded(op, n, textFonts(n).concat([v]));
    setAllRuns(n, 'fontName', { family: v.family, style: v.style });
  } };
  P.fontSize = { get: n => runStyle(n, 'fontSize'), set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); setAllRuns(n, 'fontSize', num(op, v, { min: 1 }, n)); } }; // [real]
  P.lineHeight = { get: n => runStyle(n, 'lineHeight'), set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); setAllRuns(n, 'lineHeight', lineHeightV(op, v, n)); } };
  P.letterSpacing = { get: n => runStyle(n, 'letterSpacing'), set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); setAllRuns(n, 'letterSpacing', letterSpacingV(op, v, n)); } };
  P.textCase = { get: n => runStyle(n, 'textCase'), set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); setAllRuns(n, 'textCase', enumv(op, v, ['ORIGINAL', 'UPPER', 'LOWER', 'TITLE'], n)); } };
  P.textDecoration = { get: n => runStyle(n, 'textDecoration'), set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); setAllRuns(n, 'textDecoration', enumv(op, v, ['NONE', 'UNDERLINE', 'STRIKETHROUGH'], n)); } };
  P.textAlignHorizontal = { get: n => n._p.textAlignHorizontal, set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); n._p.textAlignHorizontal = enumv(op, v, ['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED'], n); } };
  P.textAlignVertical = { get: n => n._p.textAlignVertical, set: (n, v, op) => { n._p.textAlignVertical = enumv(op, v, ['TOP', 'CENTER', 'BOTTOM'], n); } };
  P.textAutoResize = { get: n => n._p.textAutoResize, set: (n, v, op) => { requireLoaded(op, n, textFonts(n)); n._p.textAutoResize = enumv(op, v, ['NONE', 'WIDTH_AND_HEIGHT', 'HEIGHT', 'TRUNCATE'], n); } };
  P.textTruncation = { get: n => n._p.textTruncation, set: (n, v, op) => { n._p.textTruncation = enumv(op, v, ['DISABLED', 'ENDING'], n); } };
  P.maxLines = { get: n => n._p.maxLines, set: (n, v, op) => { n._p.maxLines = v === null ? null : num(op, v, { min: 1, int: true }, n); } }; // [real]
  P.paragraphSpacing = { get: n => n._p.paragraphSpacing, set: (n, v, op) => { n._p.paragraphSpacing = num(op, v, { min: 0 }, n); } };

  // methods
  const M = {};
  M.resize = (n, w, h) => {
    const op = 'resize';
    num(op, w, { min: 0 }, n); num(op, h, { min: 0 }, n);                                                       // [real] 0 accepted
    if (n.type === 'SECTION') reject(op, 'use resizeWithoutConstraints on sections', n);
    n._p.width = Math.max(w, 0.0001); n._p.height = Math.max(h, 0.0001);
  };
  M.lockAspectRatio = (n) => { n._p.targetAspectRatio = { x: n._p.width, y: n._p.height }; };
  M.unlockAspectRatio = (n) => { n._p.targetAspectRatio = null; };
  M.resizeWithoutConstraints = (n, w, h) => { num('resizeWithoutConstraints', w, { min: 0 }, n); num('resizeWithoutConstraints', h, { min: 0 }, n); n._p.width = w; n._p.height = h; };
  function isAncestor(a, b) { for (let p = b; p; p = p._parent) if (p === a) return true; return false; }
  function insideInstance(n) { for (let p = n; p; p = p._parent) if (p.type === 'INSTANCE') return true; return false; }
  M.insertChild = (n, index, child) => {
    const op = 'insertChild';
    if (!n._children) reject(op, 'node cannot have children', n);
    if (!child || !(child instanceof Node)) reject(op, 'Expected node', n);
    if (child._removed) reject(op, 'The node (id ' + child.id + ') does not exist', n);
    if (insideInstance(n)) reject(op, 'Cannot move node. New parent is an instance or is inside of an instance', n); // [real]
    if (isAncestor(child, n)) reject(op, 'Cannot move node. A node cannot be a child of itself or its descendants', n);
    if (n.type === 'COMPONENT_SET' && child.type !== 'COMPONENT') reject(op, 'Component sets can only contain components', n);
    if (['PAGE', 'SECTION'].includes(child.type) && n.type !== 'DOCUMENT' && !(child.type === 'SECTION' && ['PAGE', 'SECTION'].includes(n.type))) reject(op, 'Cannot move a ' + child.type + ' into ' + n.type, n);
    if (child.type === 'COMPONENT' && insideComponentLike(n) && n.type !== 'COMPONENT_SET') reject(op, 'Cannot move a component into a component', n);
    num(op, index, { min: 0, max: n._children.length, int: true }, n);
    if (child._parent) {
      const arr = child._parent._children; const at = arr.indexOf(child);
      arr.splice(at, 1);
      if (child._parent === n && at < index) index--;            // moving within the same parent
    }
    n._children.splice(index, 0, child);
    child._parent = n; child._grid = null;
    if (!isAL(n)) { child._p.layoutPositioning = 'AUTO'; child._p.layoutSizingHorizontal = 'FIXED'; child._p.layoutSizingVertical = 'FIXED'; }
  };
  function insideComponentLike(n) { for (let p = n; p; p = p._parent) if (p.type === 'COMPONENT' || p.type === 'INSTANCE') return true; return false; }
  M.appendChild = (n, child) => M.insertChild(n, n._children ? n._children.length : 0, child);
  M.appendChildAt = (n, child, r, c) => {
    const op = 'appendChildAt';
    if (n._p.layoutMode !== 'GRID') reject(op, 'appendChildAt requires layoutMode === GRID', n);
    num(op, r, { min: 0, int: true }, n); num(op, c, { min: 0, int: true }, n);
    gridCheck(op, n, child, { r, c, rs: 1, cs: 1 });
    M.appendChild(n, child); child._grid = { r, c, rs: 1, cs: 1 };
  };
  M.remove = (n) => {
    if (n._removed) reject('remove', 'The node (id ' + n.id + ') does not exist', n);
    if (n._parent && insideInstance(n._parent)) reject('remove', 'Cannot remove a child of an instance', n);
    if (n._parent) { const arr = n._parent._children; arr.splice(arr.indexOf(n), 1); }
    const kill = x => { x._removed = true; byId.delete(x.id); (x._children || []).forEach(kill); };
    kill(n); n._parent = null;
  };
  function walk(n, fn) { (n._children || []).forEach(c => { fn(c); walk(c, fn); }); }
  M.findAll = (n, cb) => { const out = []; walk(n, c => { if (!cb || cb(proxy(c))) out.push(proxy(c)); }); return out; };
  M.findOne = (n, cb) => M.findAll(n, cb)[0] || null;
  M.findAllWithCriteria = (n, crit) => {
    const out = [];
    walk(n, c => {
      if (crit.types && !crit.types.includes(c.type)) return;
      if (crit.pluginData && crit.pluginData.keys && !crit.pluginData.keys.some(k => c._plugin[k])) return;
      out.push(proxy(c));
    });
    return out;
  };
  M.setPluginData = (n, k, v) => {
    if (typeof k !== 'string' || typeof v !== 'string') reject('setPluginData', 'key and value must be strings', n);
    if (k.length + v.length > 100000) reject('setPluginData', 'Plugin data is too large (100 kB per entry)', n);   // [docs]
    if (v === '') delete n._plugin[k]; else n._plugin[k] = v;
  };
  M.getPluginData = (n, k) => n._plugin[k] || '';
  M.getPluginDataKeys = (n) => Object.keys(n._plugin);
  M.setSharedPluginData = (n, ns, k, v) => { n._shared[ns + ':' + k] = v; };
  M.getSharedPluginData = (n, ns, k) => n._shared[ns + ':' + k] || '';
  M.setRelaunchData = (n, data) => {
    const cmds = (opts.manifest && opts.manifest.relaunchButtons || []).map(b => b.command);
    for (const k of Object.keys(data)) {
      if (k !== 'open' && !cmds.includes(k)) reject('setRelaunchData', 'relaunch command "' + k + '" is not in manifest.relaunchButtons', n); // [docs]
      if (typeof data[k] !== 'string') reject('setRelaunchData', 'descriptions must be strings', n);
      if (data[k].length > 1000) reject('setRelaunchData', 'description too long', n);
    }
    n._relaunch = Object.assign({}, data);
  };
  M.getRelaunchData = (n) => Object.assign({}, n._relaunch);
  M.setReactionsAsync = async (n, reactions) => {
    if (!Array.isArray(reactions)) reject('setReactionsAsync', 'Expected array', n);
    reactions.forEach((r, i) => {
      if (!r.trigger || !r.trigger.type) reject('setReactionsAsync', 'Reaction at index ' + i + ' has no trigger', n);
      (r.actions || []).forEach(a => {
        if (a.type === 'NODE') {
          const dest = byId.get(a.destinationId);
          if (!dest) reject('setReactionsAsync', 'Reaction at index ' + i + ' was invalid (destination ' + a.destinationId + ' was rejected)', n);
          if (a.navigation === 'SCROLL_TO' && topFrame(dest) !== topFrame(n)) reject('setReactionsAsync', 'Reaction at index ' + i + ' was invalid (SCROLL_TO destination must be in the same top-level frame)', n); // [real]
          if (a.transition) {
            enumv('setReactionsAsync', a.transition.type, ['DISSOLVE', 'SMART_ANIMATE', 'SCROLL_ANIMATE', 'MOVE_IN', 'MOVE_OUT', 'PUSH', 'SLIDE_IN', 'SLIDE_OUT'], n);
            num('setReactionsAsync', a.transition.duration, { min: 0, max: 10 }, n);
            const e = a.transition.easing; if (!e || !e.type) reject('setReactionsAsync', 'transition.easing required', n);
          }
        }
      });
    });
    n._p.reactions = clone(reactions);
  };
  function topFrame(n) { let t = n; for (let p = n; p && p.type !== 'PAGE' && p.type !== 'SECTION'; p = p._parent) t = p; return t; }
  M.setExplicitVariableModeForCollection = (n, coll, modeId) => { if (!coll.modes.some(m => m.modeId === modeId)) reject('setExplicitVariableModeForCollection', 'unknown mode', n); };
  M.setFillStyleIdAsync = async (n, id) => { if (!styles.has(id)) reject('setFillStyleIdAsync', 'style not found', n); n._p.fillStyleId = id; };
  M.setStrokeStyleIdAsync = async (n, id) => { if (!styles.has(id)) reject('setStrokeStyleIdAsync', 'style not found', n); n._p.strokeStyleId = id; };
  M.setEffectStyleIdAsync = async (n, id) => { if (!styles.has(id)) reject('setEffectStyleIdAsync', 'style not found', n); n._p.effectStyleId = id; };
  M.createInstance = (n) => {
    if (n.type !== 'COMPONENT') reject('createInstance', 'not a component', n);
    const inst = cloneTree(n, 'INSTANCE');
    inst._main = proxy(n);
    return proxy(inst);
  };
  M.getMainComponentAsync = async (n) => n._main || null;
  M.clone = (n) => proxy(cloneTree(n, n.type));
  // component properties [docs]: variants can't own properties, their set does
  M.addComponentProperty = (n, name, type, def) => {
    if (!(n.type === 'COMPONENT_SET' || (n.type === 'COMPONENT' && !(n._parent && n._parent.type === 'COMPONENT_SET')))) reject('addComponentProperty', 'Can only add component properties to a component set or non-variant component', n);
    if (!['TEXT', 'BOOLEAN', 'INSTANCE_SWAP', 'VARIANT'].includes(type)) reject('addComponentProperty', 'invalid type', n);
    const key = type === 'VARIANT' ? name : name + '#' + (idSeq++) + ':0';
    n._p.propDefs = Object.assign({}, n._p.propDefs, { [key]: { type, defaultValue: def } });
    return key;
  };
  P.componentPropertyDefinitions = { get: n => clone(n._p.propDefs || {}) };
  P.componentPropertyReferences = { get: n => n._p.propRefs || null, set: (n, v, op) => {
    if (!insideComponentLike(n)) reject(op, 'Node is not inside a component', n);
    n._p.propRefs = clone(v);
  } };
  M.setProperties = (n, props) => {
    if (n.type !== 'INSTANCE') reject('setProperties', 'not an instance', n);
    const main = unwrap(n._main), owner = main._parent && main._parent.type === 'COMPONENT_SET' ? main._parent : main;
    const defs = owner._p.propDefs || {};
    Object.keys(props).forEach(k => {
      if (!defs[k]) reject('setProperties', 'Could not find a component property with name: ' + k, n);
      const walk = t => { if (t.type === 'TEXT' && t._p.propRefs && t._p.propRefs.characters === k) P.characters.set(t, String(props[k]), 'setProperties'); (t._children || []).forEach(walk); };
      walk(n);
    });
  };
  function cloneTree(src, type) {
    const c = new Node(type, clone(Object.assign({}, src._p)));
    c._chars = src._chars; c._runs = src._runs ? clone(src._runs) : undefined;
    c._plugin = Object.assign({}, src._plugin);
    (src._children || []).forEach(ch => { const cc = cloneTree(ch, ch.type === 'COMPONENT' ? 'INSTANCE' : ch.type); cc._parent = c; c._children.push(cc); });
    return c;
  }
  // text range methods
  function range(op, n, s, e) {
    num(op, s, { int: true }, n); num(op, e, { int: true }, n);
    if (s >= e) reject(op, "Empty range selected. 'end' must be greater than 'start'", n);                         // [real]
    if (s < 0 || s >= n._chars.length || e > n._chars.length) reject(op, "Range outside of available characters. 'start' must be less than node.characters.length and 'end' must be less than or equal to node.characters.length", n); // [real]
  }
  function splitRuns(n, s, e) {
    const out = [];
    for (const r of n._runs) {
      if (r.end <= s || r.start >= e) { out.push(r); continue; }
      if (r.start < s) out.push(Object.assign({}, r, { end: s }));
      out.push(Object.assign({}, r, { start: Math.max(r.start, s), end: Math.min(r.end, e), _hit: true }));
      if (r.end > e) out.push(Object.assign({}, r, { start: e }));
    }
    n._runs = out;
  }
  function setRange(key, validate) {
    return (n, s, e, v) => {
      const op = 'setRange' + key.charAt(0).toUpperCase() + key.slice(1);
      range(op, n, s, e);
      const fontsHere = n._runs.filter(r => r.start < e && r.end > s).map(r => r.fontName);
      requireLoaded(op, n, key === 'fontName' ? fontsHere.concat([v]) : fontsHere);
      const val = validate ? validate(op, v, n) : clone(v);
      splitRuns(n, s, e);
      n._runs.forEach(r => { if (r._hit) { r[key] = val; delete r._hit; } });
    };
  }
  M.setRangeFontName = setRange('fontName', (op, v, n) => { onlyKeys(op, v, ['family', 'style'], '', n); return { family: v.family, style: v.style }; });
  M.setRangeFontSize = setRange('fontSize', (op, v, n) => num(op, v, { min: 1 }, n));
  M.setRangeFills = setRange('fills', (op, v, n) => paints(op, v, n));
  M.setRangeLineHeight = setRange('lineHeight', lineHeightV);
  M.setRangeLetterSpacing = setRange('letterSpacing', letterSpacingV);
  M.setRangeTextCase = setRange('textCase', (op, v, n) => enumv(op, v, ['ORIGINAL', 'UPPER', 'LOWER', 'TITLE'], n));       // [real] SMALL_CAPS font-dependent
  M.setRangeTextDecoration = setRange('textDecoration', (op, v, n) => enumv(op, v, ['NONE', 'UNDERLINE', 'STRIKETHROUGH'], n));
  M.setRangeHyperlink = setRange('hyperlink', (op, v, n) => {
    if (v === null) return null;
    if (v.type === 'URL' && !/^(https?:\/\/|mailto:|tel:)/i.test(v.value)) reject(op, 'Unsupported or invalid hyperlink url', n); // [real]
    return clone(v);
  });
  M.setRangeTextStyleIdAsync = async (n, s, e, id) => { range('setRangeTextStyleIdAsync', n, s, e); if (!styles.has(id)) reject('setRangeTextStyleIdAsync', 'style not found', n); const st = styles.get(id); requireLoaded('setRangeTextStyleIdAsync', n, [st.fontName]); };
  M.setRangeFillStyleIdAsync = async (n, s, e, id) => { range('setRangeFillStyleIdAsync', n, s, e); if (!styles.has(id)) reject('setRangeFillStyleIdAsync', 'style not found', n); };
  M.setRangeListOptions = setRange('listOptions', (op, v, n) => { onlyKeys(op, v, ['type'], '', n); enumv(op, v.type, ['ORDERED', 'UNORDERED', 'NONE'], n); return { type: v.type }; }); // [docs]
  function floatVar(op, v, n) {
    const real = v && variables.get(v.id);
    if (!real) reject(op, 'variable not found', n);
    if (real.resolvedType !== 'FLOAT') reject(op, 'variable type ' + real.resolvedType + ' cannot be bound to a number field', n); // [docs]
    return { type: 'VARIABLE_ALIAS', id: real.id };
  }
  M.setBoundVariable = (n, field, v) => {
    const op = 'setBoundVariable';
    const OK = ['width', 'height', 'itemSpacing', 'counterAxisSpacing', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius', 'strokeWeight', 'opacity', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight'];
    if (!OK.includes(field)) reject(op, 'field ' + field + ' is not bindable', n);
    if (field.indexOf('padding') === 0 || field === 'itemSpacing') { if (!isAL(n)) reject(op, field + ' only exists on auto-layout frames', n); }
    if (n.type === 'TEXT' && /Radius$/.test(field)) reject(op, 'no such property', n);
    n._p.boundVariables = Object.assign({}, n._p.boundVariables, { [field]: floatVar(op, v, n) });
  };
  M.setRangeBoundVariable = (n, s, e, field, v) => {
    const op = 'setRangeBoundVariable';
    if (!['fontSize', 'letterSpacing', 'lineHeight', 'paragraphSpacing', 'paragraphIndent', 'fontFamily', 'fontStyle', 'fontWeight'].includes(field)) reject(op, 'field ' + field + ' is not bindable', n); // [docs]
    setRange('boundFontSize', () => floatVar(op, v, n))(n, s, e, v);
  };
  M.getRangeFontName = (n, s, e) => { range('getRangeFontName', n, s, e); const rs = n._runs.filter(r => r.start < e && r.end > s); const k = fontKey(rs[0].fontName); return rs.every(r => fontKey(r.fontName) === k) ? Object.assign({}, rs[0].fontName) : MIXED; };
  M.getStyledTextSegments = (n, fields) => {
    const segs = [];
    for (const r of n._runs) {
      const seg = { start: r.start, end: r.end, characters: n._chars.slice(r.start, r.end) };
      fields.forEach(f => { seg[f] = clone(r[f] === undefined ? n._p[f] : r[f]); });
      const prev = segs[segs.length - 1];
      if (prev && fields.every(f => JSON.stringify(prev[f]) === JSON.stringify(seg[f]))) { prev.end = r.end; prev.characters += seg.characters; }
      else segs.push(seg);
    }
    return segs;
  };

  const proxies = new WeakMap();
  function proxy(n) {
    if (!n) return n;
    if (proxies.has(n)) return proxies.get(n);
    const px = new Proxy(n, {
      get(t, k) {
        if (typeof k === 'symbol') return undefined;
        if (k === 'id' || k === 'type') return t[k];
        if (k === 'toJSON') return undefined;
        if (t._removed && k !== 'removed' && k !== 'id') reject('get ' + k, 'The node with id ' + JSON.stringify(t.id) + ' does not exist', t);
        if (M[k]) return (...a) => M[k](t, ...a.map(unwrap));
        if (k === 'characters' && t.type === 'TEXT') return t._chars;
        if (P[k] && P[k].get) {
          const v = P[k].get(t);
          if (k === 'children') return v && v.map(proxy);
          if (k === 'parent') return proxy(v);
          return v;
        }
        if (k === 'then') return undefined;
        return undefined;
      },
      set(t, k, v) {
        const op = 'set_' + String(k);
        if (t._removed) reject(op, 'The node with id ' + JSON.stringify(t.id) + ' does not exist', t);
        if (TEXT_PROPS.includes(k)) {
          if (t.type !== 'TEXT') reject('node.' + String(k), "no such property '" + String(k) + "' on " + t.type + ' node', t);
          P[k].set(t, v, op); return true;
        }
        if (!P[k] || !P[k].set) reject('node.' + String(k), "no such property '" + String(k) + "' on " + t.type + ' node', t); // [real]
        if (t._parent && insideInstance(t._parent) && ['x', 'y'].includes(k)) reject(op, 'Cannot move a child of an instance', t);
        P[k].set(t, v, op);
        return true;
      },
      has(t, k) {
        if (k === 'findAll' || k === 'findAllWithCriteria') return !!t._children;
        if (k === 'layoutMode') return FRAMEISH.includes(t.type);
        if (k === 'fills' || k === 'strokes' || k === 'effects') return t.type !== 'SECTION' || k === 'fills';
        if (k === 'scrollBehavior') return false;                                                               // [real]
        return k in M || k in P || k === 'id' || k === 'type';
      },
    });
    proxies.set(n, px);
    return px;
  }
  const unwrapMap = new WeakMap();
  function unwrap(v) { if (v && typeof v === 'object' && byIdProxy(v)) return byIdProxy(v); return v; }
  function byIdProxy(v) { try { const id = v.id; const n = byId.get(id); return n && proxies.get(n) === v ? n : null; } catch (e) { return null; } }

  function make(type, props) { const n = new Node(type, props); if (type === 'TEXT') { n._chars = ''; n._runs = []; n._p.fontName = { family: 'Inter', style: 'Regular' }; n._p.fontSize = 12; n._p.fills = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }]; n._p.lineHeight = { unit: 'AUTO' }; n._p.letterSpacing = { unit: 'PERCENT', value: 0 }; n._p.textCase = 'ORIGINAL'; n._p.textDecoration = 'NONE'; n._p.textAutoResize = 'WIDTH_AND_HEIGHT'; n._p.textAlignHorizontal = 'LEFT'; } return n; }

  const doc = make('DOCUMENT');
  const page = make('PAGE', { name: 'Page 1' });
  page._parent = doc; doc._children.push(page);
  let flowStartingPoints = [];
  let selection = [];
  const pageProxy = proxy(page);
  P.flowStartingPoints = { get: () => clone(flowStartingPoints.filter(f => byId.has(f.nodeId))),   // [docs] deleted frames drop out
    set: (n, v) => { v.forEach(f => { if (!byId.get(f.nodeId)) reject('set_flowStartingPoints', 'node not found', n); }); flowStartingPoints = clone(v); } };
  P.selection = { get: () => selection.map(proxy), set: (n, v) => { selection = v.map(unwrap); } };

  // ── images ────────────────────────────────────────────────────────────────
  function sniffImage(b) {
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { type: 'png', w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 };
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { type: 'gif', w: b[6] | b[7] << 8, h: b[8] | b[9] << 8 };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'jpeg', h: b[i + 5] << 8 | b[i + 6], w: b[i + 7] << 8 | b[i + 8] };
        i += 2 + (b[i + 2] << 8 | b[i + 3]);
      }
      return { type: 'jpeg', w: 0, h: 0 };
    }
    return null;
  }
  let hashSeq = 0;
  function createImage(bytes) {
    if (!(bytes instanceof Uint8Array)) reject('createImage', 'Expected Uint8Array', null);
    const info = sniffImage(bytes);
    if (!info) reject('createImage', 'Image type is unsupported', null);                                        // [real]
    if (info.w > 4096 || info.h > 4096) reject('createImage', 'Image is too large (max 4096 px per side)', null); // [docs]
    const key = bytes.length + ':' + bytes.slice(0, 64).join(',') + bytes.slice(-64).join(',');
    for (const [h, im] of sim.images) if (im.key === key) return imageObj(h);
    const hash = (++hashSeq).toString(16).padStart(40, '0');
    sim.images.set(hash, { key, width: info.w, height: info.h, type: info.type, size: bytes.length });
    return imageObj(hash);
  }
  function imageObj(hash) { const im = sim.images.get(hash); return { hash, getSizeAsync: async () => ({ width: im.width, height: im.height }), getBytesAsync: async () => new Uint8Array(0) }; }

  // ── SVG ───────────────────────────────────────────────────────────────────
  function createNodeFromSvg(svg) {
    if (typeof svg !== 'string' || !/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(svg)) reject('createNodeFromSvg', 'Failed to convert SVG file', null);
    // Well-formedness: every non-void tag closes ([real] an unclosed <rect> fails).
    const stack = [];
    const re = /<\/?([a-zA-Z][\w:.-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*(\/?)>/g;
    let m, pos = 0;
    const body = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<\?[\s\S]*?\?>/g, '');
    while ((m = re.exec(body))) {
      if (/\s[^\s=>\/]+\s*=\s*[^"'\s>]/.test(m[2])) reject('createNodeFromSvg', 'Failed to convert SVG file (unquoted attribute)', null);
      if (m[0][1] === '/') { const top = stack.pop(); if (top !== m[1]) reject('createNodeFromSvg', 'Failed to convert SVG file (mismatched </' + m[1] + '>)', null); }
      else if (!m[3]) stack.push(m[1]);
      pos = re.lastIndex;
    }
    if (stack.length) reject('createNodeFromSvg', 'Failed to convert SVG file (unclosed <' + stack[stack.length - 1] + '>)', null);
    const f = make('FRAME', { name: 'svg', fills: [] });
    const w = /\bwidth="([\d.]+)/.exec(svg), h = /\bheight="([\d.]+)/.exec(svg);
    f._p.width = w ? +w[1] : 100; f._p.height = h ? +h[1] : 100;
    const drawables = (svg.match(/<(path|rect|circle|ellipse|line|polyline|polygon|text|image)\b/g) || []).length;
    const externalUse = /<use\b[^>]*\bhref="[^"#][^"]*#/.test(svg);
    const localUse = (svg.match(/<use\b[^>]*href="#([^"]+)"/g) || []).length;
    if (drawables === 0) sim.warnings.push('createNodeFromSvg produced an empty frame' + (externalUse ? ' (<use> points to an external sprite: Figma does not load it)' : '') + (localUse ? ' (local <use> without the referenced <symbol> inlined)' : ''));
    for (let i = 0; i < Math.min(drawables, 50); i++) { const v = make('VECTOR'); v._parent = f; f._children.push(v); }
    return proxy(f);
  }

  // ── variables & styles ────────────────────────────────────────────────────
  const collections = new Map(), variables = new Map(), styles = new Map();
  let modeSeq = 0;
  function createVariableCollection(name) {
    const id = 'VariableCollectionId:' + (++idSeq);
    const modeId = 'm' + (++modeSeq);
    const c = { id, name, modes: [{ modeId, name: 'Mode 1' }], defaultModeId: modeId, variableIds: [],
      addMode(n) { if (this.modes.length >= planModes) reject('addMode', 'Limited to ' + planModes + ' modes only', null); const mid = 'm' + (++modeSeq); this.modes.push({ modeId: mid, name: n }); return mid; }, // [real]
      renameMode(mid, n) { const m = this.modes.find(x => x.modeId === mid); if (!m) reject('renameMode', 'mode not found', null); m.name = n; },
      remove() { collections.delete(id); } };
    collections.set(id, c);
    return c;
  }
  function createVariable(name, coll, type) {
    if (typeof coll === 'string') coll = collections.get(coll);
    if (!coll) reject('createVariable', 'collection not found', null);
    if (!name) reject('createVariable', 'name cannot be empty', null);                                         // [real]
    if (/[.{}$]/.test(name) || /^\$/.test(name)) reject('createVariable', 'invalid variable name', null);      // [real]
    if (/(^\/|\/\/|\/$)/.test(name)) reject('createVariable', 'name cannot contain empty path', null);        // [real]
    for (const id of coll.variableIds) if (variables.get(id).name === name) reject('createVariable', 'duplicate variable name', null); // [real]
    const id = 'VariableID:' + (++idSeq);
    const v = { id, name, resolvedType: type, variableCollectionId: coll.id, valuesByMode: {}, scopes: ['ALL_SCOPES'],
      setValueForMode(mid, val) {
        if (!coll.modes.some(m => m.modeId === mid)) reject('setValueForMode', 'mode not found', null);
        if (type === 'COLOR') { onlyKeys('setValueForMode', val, ['r', 'g', 'b', 'a'], 'value', null); ['r', 'g', 'b', 'a'].forEach(k => val[k] !== undefined && num('setValueForMode', val[k], { min: 0, max: 1, path: k }, null)); }
        this.valuesByMode[mid] = clone(val);
      },
      remove() { variables.delete(id); } };
    variables.set(id, v); coll.variableIds.push(id);
    return v;
  }
  function makeStyle(type) {
    const id = 'S:' + type + ':' + (++idSeq);
    const st = { id, type, name: '', remove() { styles.delete(id); } };
    if (type === 'PAINT') { let p = []; Object.defineProperty(st, 'paints', { get: () => p, set: v => { p = paints('set_paints', v, null); }, enumerable: true }); }
    if (type === 'EFFECT') { let e = []; Object.defineProperty(st, 'effects', { get: () => e, set: v => { e = effects('set_effects', v, null); }, enumerable: true }); }
    if (type === 'TEXT') {
      let fn = { family: 'Inter', style: 'Regular' };
      Object.defineProperty(st, 'fontName', { get: () => fn, set: v => { requireLoaded('set_fontName', null, [v]); fn = v; }, enumerable: true });
      Object.assign(st, { fontSize: 12, lineHeight: { unit: 'AUTO' }, letterSpacing: { unit: 'PERCENT', value: 0 }, textCase: 'ORIGINAL' });
    }
    styles.set(id, st);
    return st;
  }

  // ── UI channel ────────────────────────────────────────────────────────────
  const uiHandlers = [];
  const eventHandlers = {};
  const ui = {
    _onmessage: null,
    postMessage(msg) {
      try { structuredClone(msg); } catch (e) { reject('figma.ui.postMessage', 'message is not structured-cloneable: ' + e.message, null); }
      if (containsSymbol(msg)) reject('figma.ui.postMessage', 'Cannot clone a Symbol (figma.mixed?)', null);
      sim.uiOut.push(msg);
      if (sim.onUiMessage) sim.onUiMessage(msg);
    },
    on(type, fn) { if (type === 'message') uiHandlers.push(fn); },
    off(type, fn) { const i = uiHandlers.indexOf(fn); if (i >= 0) uiHandlers.splice(i, 1); },
    resize(w, h) { num('ui.resize', w, { min: 0 }, null); num('ui.resize', h, { min: 0 }, null); },
    show() {}, hide() {}, close() {},
  };
  Object.defineProperty(ui, 'onmessage', { get() { return this._onmessage; }, set(fn) { this._onmessage = fn; } });
  function containsSymbol(v, depth = 0) {
    if (typeof v === 'symbol') return true;
    if (!v || typeof v !== 'object' || depth > 50 || ArrayBuffer.isView(v)) return false;
    return Object.keys(v).some(k => containsSymbol(v[k], depth + 1));
  }

  const figma = {
    mixed: MIXED,
    command: opts.command || '',
    apiVersion: '1.0.0',
    editorType: 'figma',
    showUI(html, o) { sim.uiOptions = o; sim.uiHtmlLength = html.length; },
    ui,
    on(t, fn) { (eventHandlers[t] = eventHandlers[t] || []).push(fn); },
    off() {},
    once(t, fn) { figma.on(t, fn); },
    parameters: { on() {} },
    notify(m) { sim.notifications.push(String(m)); return { cancel() {} }; },
    closePlugin(m) { sim.closed = true; if (m) sim.notifications.push(String(m)); },
    get root() { return proxy(doc); },
    get currentPage() { return pageProxy; },
    set currentPage(v) { reject('set_currentPage', 'Setting figma.currentPage is not supported with documentAccess: dynamic-page. Use figma.setCurrentPageAsync', null); }, // [docs]
    viewport: { scrollAndZoomIntoView() {}, center: { x: 0, y: 0 }, zoom: 1 },
    getNodeById() { reject('getNodeById', 'Cannot call with documentAccess: dynamic-page. Use figma.getNodeByIdAsync instead.', null); }, // [docs]
    async getNodeByIdAsync(id) { const n = byId.get(id); return n ? proxy(n) : null; },
    createFrame() { return proxy(make('FRAME', { fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }], layoutMode: 'NONE', clipsContent: true })); },
    createRectangle() { return proxy(make('RECTANGLE', { fills: [{ type: 'SOLID', color: { r: 0.85, g: 0.85, b: 0.85 } }] })); },
    createText() { return proxy(make('TEXT')); },
    createSection() { return proxy(make('SECTION', { fills: [] })); },
    createComponent() { return proxy(make('COMPONENT', { layoutMode: 'NONE' })); },
    createComponentFromNode(node) {
      const n = unwrap(node);
      if (!n || !FRAMEISH.concat(['RECTANGLE', 'TEXT', 'GROUP', 'VECTOR']).includes(n.type) || insideComponentLike(n) || n.type === 'COMPONENT') reject('createComponentFromNode', 'Cannot create component from node', n); // [real]
      const c = new Node('COMPONENT', n._p);
      c.id = n.id; byId.set(c.id, c);
      c._children = n._children; c._plugin = n._plugin; c._relaunch = n._relaunch;
      (c._children || []).forEach(ch => { ch._parent = c; });
      const par = n._parent;
      if (par) { const arr = par._children; arr[arr.indexOf(n)] = c; c._parent = par; }
      n._removed = true; proxies.delete(n);
      return proxy(c);
    },
    combineAsVariants(nodes, parent) {
      const list = nodes.map(unwrap);
      if (!list.length || list.some(n => n.type !== 'COMPONENT')) reject('combineAsVariants', 'All nodes must be components', null);
      const set = make('COMPONENT_SET', { layoutMode: 'NONE' });
      M.appendChild(unwrap(parent), set);
      list.forEach(n => M.appendChild(set, n));
      return proxy(set);
    },
    createNodeFromSvg,
    createImage,
    getImageByHash(h) { return sim.images.has(h) ? imageObj(h) : null; },
    async loadFontAsync(f) {
      if (!f || typeof f.family !== 'string' || typeof f.style !== 'string') reject('loadFontAsync', 'Expected { family, style }', null);
      if (!fontSet.has(fontKey(f))) { const famExists = availableFonts.some(x => x.family === f.family); reject('loadFontAsync', 'The font "' + f.family + ' ' + f.style + '" could not be loaded.' + (famExists ? '' : ' The font family "' + f.family + '" does not exist.'), null); }
      await null; loadedFonts.add(fontKey(f));
    },
    async listAvailableFontsAsync() { return availableFonts.map(f => ({ fontName: { family: f.family, style: f.style } })); },
    clientStorage: {
      async getAsync(k) { return clone(sim.clientStorage[k]); },
      async setAsync(k, v) { const s = JSON.stringify(v); if (s && s.length > 5e6) reject('clientStorage.setAsync', 'exceeds 5MB', null); sim.clientStorage[k] = clone(v); }, // [docs]
      async deleteAsync(k) { delete sim.clientStorage[k]; },
      async keysAsync() { return Object.keys(sim.clientStorage); },
    },
    variables: {
      createVariableCollection, createVariable,
      async getLocalVariableCollectionsAsync() { return Array.from(collections.values()); },
      async getLocalVariablesAsync(type) { return Array.from(variables.values()).filter(v => !type || v.resolvedType === type); },
      async getVariableCollectionByIdAsync(id) { return collections.get(id) || null; },
      async getVariableByIdAsync(id) { return variables.get(id) || null; },
      async importVariableByKeyAsync() { reject('importVariableByKeyAsync', 'no libraries in the simulator', null); },
      setBoundVariableForPaint(p, field, v) {
        if (field !== 'color' || !p || p.type !== 'SOLID') reject('setBoundVariableForPaint', 'only SOLID color can be bound', null);
        const out = clone(p); out.boundVariables = { color: { type: 'VARIABLE_ALIAS', id: v.id } }; return out;
      },
      getVariableById() { reject('getVariableById', 'Use getVariableByIdAsync with dynamic-page', null); },
    },
    teamLibrary: {
      async getAvailableLibraryVariableCollectionsAsync() { return opts.libraryCollections || []; },
      async getVariablesInLibraryCollectionAsync() { return []; },
    },
    createPaintStyle() { return makeStyle('PAINT'); },
    createTextStyle() { return makeStyle('TEXT'); },
    createEffectStyle() { return makeStyle('EFFECT'); },
    async getLocalPaintStylesAsync() { return Array.from(styles.values()).filter(s => s.type === 'PAINT'); },
    async getLocalTextStylesAsync() { return Array.from(styles.values()).filter(s => s.type === 'TEXT'); },
    async getLocalEffectStylesAsync() { return Array.from(styles.values()).filter(s => s.type === 'EFFECT'); },
    getLocalPaintStyles() { reject('getLocalPaintStyles', 'Use the Async version with dynamic-page', null); },
    base64Encode(u8) { return Buffer.from(u8).toString('base64'); },
    base64Decode(s) { return new Uint8Array(Buffer.from(s, 'base64')); },
  };
  // currentPage extras
  M.appendChild = M.appendChild;

  sim.figma = figma;
  sim.page = page;
  sim.byId = byId;
  sim.collections = collections; sim.variables = variables; sim.styles = styles;
  sim.loadedFonts = loadedFonts;
  sim.unwrap = unwrap;
  sim.proxy = proxy;
  sim.deliverToPlugin = async (msg) => {
    const res = [];
    if (ui._onmessage) res.push(ui._onmessage(msg, { origin: 'null' }));
    uiHandlers.forEach(h => res.push(h(msg, { origin: 'null' })));
    await Promise.all(res.map(r => Promise.resolve(r).catch(e => { sim.uncaught = (sim.uncaught || []).concat(String(e && e.stack || e)); })));
  };
  sim.emit = (type, ev) => (eventHandlers[type] || []).forEach(fn => fn(ev));
  sim.tree = () => dump(page);
  function dump(n) {
    const o = { type: n.type, name: n._p.name, x: round(n._p.x), y: round(n._p.y), w: round(n._p.width), h: round(n._p.height) };
    if (n.type === 'TEXT') { o.text = n._chars; o.fonts = Array.from(new Set(n._runs.map(r => r.fontName.family + ' ' + r.fontName.style))); }
    if (n._p.fills && n._p.fills.length) o.fills = n._p.fills.map(p => p.type);
    if (n._p.layoutMode && n._p.layoutMode !== 'NONE') o.layout = n._p.layoutMode;
    if (n._children && n._children.length) o.children = n._children.map(dump);
    return o;
  }
  const round = v => Math.round(v * 100) / 100;
  return sim;
}

// A realistic subset of what Figma lists: Google Fonts + no local fonts
// (Figma in the browser without the font helper). Inter has every style.
const DEFAULT_FONTS = [];
const W = ['Thin', 'Extra Light', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Black'];
function addFamily(fam, styles) { styles.forEach(s => DEFAULT_FONTS.push({ family: fam, style: s })); }
addFamily('Inter', W.concat(W.map(s => s === 'Regular' ? 'Italic' : s + ' Italic')));
addFamily('Roboto', ['Thin', 'Light', 'Regular', 'Medium', 'Bold', 'Black', 'Italic', 'Bold Italic']);
addFamily('Open Sans', ['Light', 'Regular', 'Medium', 'SemiBold', 'Bold', 'ExtraBold', 'Italic']);
addFamily('Montserrat', W);
addFamily('Poppins', W);
addFamily('Lato', ['Thin', 'Light', 'Regular', 'Bold', 'Black', 'Italic']);
addFamily('Noto Serif', ['Regular', 'Bold', 'Italic']);
addFamily('Roboto Mono', ['Regular', 'Medium', 'Bold']);
addFamily('JetBrains Mono', ['Regular', 'Bold']);
addFamily('DM Serif Display', ['Regular', 'Italic']);
addFamily('Noto Sans JP', ['Regular', 'Medium', 'Bold']);
addFamily('Noto Sans KR', ['Regular', 'Bold']);
addFamily('Noto Sans SC', ['Regular', 'Bold']);
addFamily('Noto Sans Arabic', ['Regular', 'Bold']);
addFamily('Noto Sans Hebrew', ['Regular', 'Bold']);
addFamily('Noto Sans Thai', ['Regular', 'Bold']);
addFamily('Noto Sans Devanagari', ['Regular', 'Bold']);
addFamily('Noto Color Emoji', ['Regular']);
addFamily('Caveat', ['Regular', 'Bold']);
addFamily('Bebas Neue', ['Regular']);
addFamily('Playfair Display', ['Regular', 'Bold', 'Italic']);

module.exports = { createFigmaSim, DEFAULT_FONTS, MIXED };
