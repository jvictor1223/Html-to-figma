const fs = require('fs');
let code = fs.readFileSync('C:\\Users\\João Calixto\\Desktop\\Claude\\Plugin\\Import HTML\\ui.html', 'utf8');

// P0.3
code = code.replace(/function parseColor\(css, allowZeroAlpha\) \{[\s\S]*?\n\}/, `const _colorCache = new Map();
function parseColor(css, allowZeroAlpha) {
  if (!css || typeof css !== 'string') return null;
  const c = css.trim().toLowerCase();
  const cacheKey = c + '_' + !!allowZeroAlpha;
  if (_colorCache.has(cacheKey)) return _colorCache.get(cacheKey);

  let result = null;
  if (c === 'transparent' || c === 'none') { result = allowZeroAlpha ? { r: 0, g: 0, b: 0, a: 0 } : null; }
  else if (c === 'currentcolor' || c === 'inherit') { result = null; }
  else if (NAMED_COLORS[c]) {
    const nc = NAMED_COLORS[c];
    result = (!allowZeroAlpha && nc.a < 0.005) ? null : nc;
  }
  else if (c.charAt(0) === '#') {
    const hex = parseHex(c);
    result = (hex && (allowZeroAlpha || hex.a >= 0.005)) ? hex : null;
  }
  else {
    let m = c.match(/^rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)$/);
    if (!m) m = c.match(/^rgba?\\(\\s*([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)$/);
    if (m) {
      const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
      if (allowZeroAlpha || a >= 0.005) result = { r: parseInt(m[1], 10)/255, g: parseInt(m[2], 10)/255, b: parseInt(m[3], 10)/255, a };
    } else {
      m = c.match(/^hsla?\\(\\s*(-?[\\d.]+)\\s*,\\s*([\\d.]+)%\\s*,\\s*([\\d.]+)%(?:\\s*,\\s*([\\d.]+))?\\s*\\)$/);
      if (!m) m = c.match(/^hsla?\\(\\s*(-?[\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)$/);
      if (m) {
        const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
        if (allowZeroAlpha || a >= 0.005) {
          const rgb = hslToRgb(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
          result = { r: rgb.r, g: rgb.g, b: rgb.b, a };
        }
      }
    }
  }
  _colorCache.set(cacheKey, result);
  return result;
}`);

// P0.5
code = code.replace(/async function fetchImageBytes\(url\) \{[\s\S]*?\n\}/, `async function fetchImageBytes(url) {
  if (!url) return null;
  try {
    const res = await fetch(url, url.startsWith('data:') ? undefined : { mode: 'cors' });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  } catch (e) { return null; }
}`);

// P0.1 / P0.2
code = code.replace(/function detectGeometricStretch\(el, alignSelf, rect\) \{([\s\S]*?)const pEl   = el\.parentElement;\n  const pCs   = _GCS\(pEl\);\n([\s\S]*?)const pRect = pEl\.getBoundingClientRect\(\);/g, 
  `function detectGeometricStretch(el, alignSelf, rect, parentCs, parentRect) {$1const pCs   = parentCs || (el.parentElement ? _GCS(el.parentElement) : null);\n  if (!pCs) return alignSelf;\n$2const pRect = parentRect || (el.parentElement ? el.parentElement.getBoundingClientRect() : null);\n  if (!pRect) return alignSelf;`);

code = code.replace(/function inferSizingSemantic\(el, rect, axis\) \{([\s\S]*?)const parentCs   = _GCS\(parent\);\n([\s\S]*?)const parentRect = parent\.getBoundingClientRect\(\);/g,
  `function inferSizingSemantic(el, rect, axis, parentCsArg, parentRectArg) {$1const parentCs   = parentCsArg || _GCS(parent);\n$2const parentRect = parentRectArg || parent.getBoundingClientRect();`);

code = code.replace(/function extractFlexChild\(cs, el, rect\) \{([\s\S]*?)const alignSelf = detectGeometricStretch\(el, cs\.alignSelf, rect\);([\s\S]*?)const wSemantic = inferSizingSemantic\(el, rect, 'width'\);\n  const hSemantic = inferSizingSemantic\(el, rect, 'height'\);/g,
  `function extractFlexChild(cs, el, rect, parentCs, parentRect) {$1const alignSelf = detectGeometricStretch(el, cs.alignSelf, rect, parentCs, parentRect);$2const wSemantic = inferSizingSemantic(el, rect, 'width', parentCs, parentRect);\n  const hSemantic = inferSizingSemantic(el, rect, 'height', parentCs, parentRect);`);

code = code.replace(/function walkElement\(el, rootRect, depth\) \{/g, `function walkElement(el, rootRect, depth, parentRect, parentCs) {`);
code = code.replace(/const fc      = extractFlexChild\(cs, el, rect\);/g, `const fc      = extractFlexChild(cs, el, rect, parentCs, parentRect);`);
code = code.replace(/const children = collectChildren\(el, rootRect, depth, cs, op\);/g, `const children = collectChildren(el, rootRect, depth, cs, op, rect);`);

code = code.replace(/function collectChildren\(el, rootRect, depth, parentCs, parentOpacity\) \{/g, `function collectChildren(el, rootRect, depth, parentCs, parentOpacity, parentRect) {`);
code = code.replace(/const ir = walkElement\(node, rootRect, depth \+ 1\);/g, `const ir = walkElement(node, rootRect, depth + 1, parentRect, parentCs);`);

code = code.replace(/async function walkElementAsync\(el, rootRect, depth\) \{/g, `async function walkElementAsync(el, rootRect, depth, parentRect, parentCs) {`);
code = code.replace(/const fc     = extractFlexChild\(cs, el, rect\);/g, `const fc     = extractFlexChild(cs, el, rect, parentCs, parentRect);`);
code = code.replace(/const children = await collectChildrenAsync\(el, rootRect, depth, cs, op\);/g, `const children = await collectChildrenAsync(el, rootRect, depth, cs, op, rect);`);

code = code.replace(/async function collectChildrenAsync\(el, rootRect, depth, parentCs, parentOpacity\) \{/g, `async function collectChildrenAsync(el, rootRect, depth, parentCs, parentOpacity, parentRect) {`);
code = code.replace(/const ir = await walkElementAsync\(node, rootRect, depth \+ 1\);/g, `const ir = await walkElementAsync(node, rootRect, depth + 1, parentRect, parentCs);`);

// Fixing the initial calls
code = code.replace(/ir = walkElement\(pageRoot, pageRect, 0\);/g, `ir = walkElement(pageRoot, pageRect, 0, null, null);`);
code = code.replace(/ir = await walkElementAsync\(pageRoot, pageRect, 0\);/g, `ir = await walkElementAsync(pageRoot, pageRect, 0, null, null);`);
code = code.replace(/ir = walkElement\(el, rootRect, 0\);/g, `ir = walkElement(el, rootRect, 0, null, null);`);
code = code.replace(/ir = await walkElementAsync\(el, rootRect, 0\);/g, `ir = await walkElementAsync(el, rootRect, 0, null, null);`);

// contents fix calls
code = code.replace(/walkElement\(child, rootRect, depth\)/g, `walkElement(child, rootRect, depth, parentRect, parentCs)`);
code = code.replace(/walkElementAsync\(child, rootRect, depth\)/g, `walkElementAsync(child, rootRect, depth, parentRect, parentCs)`);

fs.writeFileSync('C:\\Users\\João Calixto\\Desktop\\Claude\\Plugin\\Import HTML\\ui.html', code);
console.log('ui.html modified');
