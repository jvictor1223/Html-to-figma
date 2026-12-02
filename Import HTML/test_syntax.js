const fs = require('fs');

try {
  const codeJs = fs.readFileSync('code.js', 'utf8');
  new Function(codeJs);
  console.log('code.js syntax is VALID.');
} catch (e) {
  console.error('code.js syntax error:', e.message);
}

// Since ui.html contains <script> tags, let's extract them
const html = fs.readFileSync('ui.html', 'utf8');
const scriptRegex = /<script>([\s\S]*?)<\/script>/g;
let match;
while ((match = scriptRegex.exec(html)) !== null) {
  try {
    new Function(match[1]);
    console.log('ui.html <script> syntax is VALID.');
  } catch (e) {
    console.error('ui.html <script> syntax error:', e.message);
  }
}
