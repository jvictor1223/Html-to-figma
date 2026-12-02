// Syntax checks for the plugin. Run: node "Import HTML/test_syntax.js"
// Exits with 1 on any problem.
const fs = require('fs');
const path = require('path');
let failed = false;

const codeJs = fs.readFileSync(path.join(__dirname, 'code.js'), 'utf8');
try {
  new Function(codeJs);
  console.log('code.js syntax is VALID.');
} catch (e) {
  failed = true;
  console.error('code.js syntax error:', e.message);
}

// Figma's plugin sandbox (SES) refuses to run code that merely *contains*
// these patterns, even inside comments or strings:
//   "possible import expression rejected" / "possible HTML comment rejected".
const SANDBOX_RULES = [
  { name: 'import expression', re: /(^|[^.]|\.\.\.)\bimport(\s*(?:\(|\/[/*]))/g },
  { name: 'HTML comment', re: /(?:<!--|-->)/g },
];
for (const rule of SANDBOX_RULES) {
  let m;
  while ((m = rule.re.exec(codeJs)) !== null) {
    failed = true;
    const line = codeJs.slice(0, m.index).split('\n').length;
    console.error(`code.js:${line}: the Figma sandbox rejects a possible ${rule.name}: ${JSON.stringify(codeJs.slice(m.index, m.index + 40))}`);
  }
}
if (!failed) console.log('code.js passes the Figma sandbox (SES) checks.');

// Since ui.html contains <script> tags, let's extract them
const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
const scriptRegex = /<script>([\s\S]*?)<\/script>/g;
let match;
while ((match = scriptRegex.exec(html)) !== null) {
  try {
    new Function(match[1]);
    console.log('ui.html <script> syntax is VALID.');
  } catch (e) {
    failed = true;
    console.error('ui.html <script> syntax error:', e.message);
  }
}
process.exit(failed ? 1 : 0);
