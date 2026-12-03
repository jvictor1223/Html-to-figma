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

const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');

// Figma also injects ui.html into the sandbox source as the __html__ string
// (on line 1, which is why the error says "around line 1"), so the import
// rule applies to the whole ui.html too. Checked conservatively: any case,
// with or without a word boundary (sendChunkedImport( would also trip it).
const STRICT_IMPORT = /import\s*(?:\(|\/[/*])/gi;
let uiImportOk = true;
for (const [file, src] of [['ui.html', html], ['code.js', codeJs]]) {
  let m;
  STRICT_IMPORT.lastIndex = 0;
  while ((m = STRICT_IMPORT.exec(src)) !== null) {
    failed = true; uiImportOk = false;
    const line = src.slice(0, m.index).split('\n').length;
    console.error(`${file}:${line}: "import" followed by ( or a comment is rejected by the Figma sandbox: ${JSON.stringify(src.slice(Math.max(0, m.index - 20), m.index + 30))}`);
  }
}
if (uiImportOk) console.log('ui.html and code.js have no "import (" patterns (strict check).');

const scriptRegex = /<script>([\s\S]*?)<\/script>/g;
let match;
while ((match = scriptRegex.exec(html)) !== null) {
  // The HTML parser, not JS, decides where a script ends: "<!--" followed
  // later by "<script" puts it in the "double escaped" state and the real
  // closing tag is swallowed, so the whole UI silently never runs.
  const body = match[1];
  for (const bad of [/<!--/]) {
    const m2 = bad.exec(body);
    if (m2) {
      failed = true;
      const line = html.slice(0, match.index + 8 + m2.index).split('\n').length;
      console.error(`ui.html:${line}: ${JSON.stringify(m2[0])} inside the <script> body breaks HTML parsing; write it as e.g. "<!-" + "-" or "<\\/script"`);
    }
  }
  try {
    new Function(match[1]);
    console.log('ui.html <script> syntax is VALID.');
  } catch (e) {
    failed = true;
    console.error('ui.html <script> syntax error:', e.message);
  }
}
process.exit(failed ? 1 : 0);
