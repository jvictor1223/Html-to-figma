const { performance } = require('perf_hooks');

function splitTopLevelCommasBefore(str) {
  const out = [];
  let depth = 0, buf = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str.charAt(i);
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function splitTopLevelCommasAfter(str) {
  const out = [];
  let depth = 0, lastIdx = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    if (ch === 40) depth++; // '('
    else if (ch === 41) depth--; // ')'
    else if (ch === 44 && depth === 0) { // ','
      const slice = str.substring(lastIdx, i).trim();
      if (slice) out.push(slice);
      lastIdx = i + 1;
    }
  }
  const lastSlice = str.substring(lastIdx).trim();
  if (lastSlice) out.push(lastSlice);
  return out;
}

const testStr = 'rgba(0, 0, 0, 0.5) 0px 4px 6px -1px, rgba(255, 255, 255, 0.1) 0px 2px 4px -1px inset, rgb(10, 20, 30) 2px 2px 0px 0px';
const iterations = 100000;

let start1 = performance.now();
for (let i = 0; i < iterations; i++) splitTopLevelCommasBefore(testStr);
let end1 = performance.now();

let start2 = performance.now();
for (let i = 0; i < iterations; i++) splitTopLevelCommasAfter(testStr);
let end2 = performance.now();

console.log('Before (String concat):', (end1 - start1).toFixed(2), 'ms');
console.log('After (Substring):', (end2 - start2).toFixed(2), 'ms');
