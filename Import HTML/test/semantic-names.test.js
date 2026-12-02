// Semantic layer names (ui.html SECTION 25): runs ui.html in Chromium, loads
// an HTML file and checks the names, roles and selectors sent to code.js.
// Usage: node "Import HTML/test/semantic-names.test.js"  (Playwright + Chromium)
const { chromium } = require('playwright');
const fs = require('fs'), os = require('os'), path = require('path');

const HTML = `<!doctype html><html><head><title>Nomes</title><style>.plans{display:flex;gap:16px}.plan-card{padding:16px;border:1px solid #ddd;width:200px}.btn{background:#70f;color:#fff;padding:8px}</style></head><body>
<header class="site-header"><a class="logo" href="/"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Acme" width="40" height="40"></a>
<nav aria-label="Menu principal"><ul><li><a href="#a">Produto</a></li><li><a href="#b">Preços</a></li></ul></nav></header>
<main><section id="pricing"><h2>Planos e preços</h2><div class="plans">
<div class="plan-card"><h3>Plano Basic</h3><p>R$ 10</p><a class="btn btn--primary" href="#x">Assinar agora</a></div>
<div class="plan-card"><h3>Plano Pro</h3><p>R$ 30</p><a class="btn btn--primary" href="#y">Assinar agora</a></div>
</div></section>
<form><label for="em">E-mail</label><input id="em" type="email" placeholder="voce@empresa.com"><button type="submit">Enviar</button>
<svg width="16" height="16" aria-label="Buscar"><circle cx="8" cy="8" r="6"/></svg></form>
<div class="css-1x2y3z flex p-4"><span>Genérico</span></div></main><footer><p>© Acme</p></footer></body></html>`;

(async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'easyhtml-names-')), 'names.html');
  fs.writeFileSync(file, HTML);
  const b = await chromium.launch(); const p = await b.newPage();
  await p.addInitScript(() => { window.__out = []; const o = window.postMessage.bind(window); window.postMessage = (m, t) => { if (m && m.pluginMessage) window.__out.push(m.pluginMessage); else o(m, t); }; });
  await p.goto('file://' + path.resolve(__dirname, '..', 'ui.html'));
  await p.setInputFiles('#file-input', file);
  await p.waitForFunction(() => !document.getElementById('import-btn').disabled, null, { timeout: 60000 });
  await p.click('#import-btn');
  const raw = await p.evaluate(() => window.__out.filter(m => m.type === 'import-root').map(m => m.chunk).join(''));
  await b.close();
  const all = [];
  (function w(n) { if (!n) return; all.push(n); (n.children || []).forEach(w); })(JSON.parse(raw)[0]);
  const byName = (nm) => all.find(n => n.name === nm);
  let fails = 0;
  const check = (ok, msg) => { if (!ok) { fails++; console.log('FAIL', msg); } else console.log('PASS', msg); };
  check(byName('Header') && byName('Header').role === 'Header', 'landmark <header> → "Header"');
  check(byName('Nav / Menu principal'), 'aria-label labels the nav');
  check(byName('Logo'), 'class "logo" beats the <a> tag');
  check(byName('Image / Acme'), 'img alt is the label');
  check(byName('Section / Planos e preços') && byName('Section / Planos e preços').selector === '#pricing', 'section takes its heading; selector stops at the id');
  check(byName('Plans'), 'a list of cards does not take the first card title');
  const cards = all.filter(n => n.role === 'Pricing');
  check(cards.length === 2 && cards[0].name === 'Pricing / Plano Basic' && cards[1].name === 'Pricing / Plano Pro', 'cards: "Pricing / <title>"');
  check(cards.length === 2 && cards[0].nodeKey === cards[1].nodeKey, 'cards share a structural key (component detection)');
  check(all.filter(n => n.name === 'Button / Assinar agora').length === 2, 'a.btn → "Button / <text>"');
  check(byName('Input / E-mail'), 'input labelled by <label for>');
  check(byName('Icon / Buscar') && byName('Icon / Buscar').type === 'svg', 'inline svg is a vector named by aria-label');
  check(byName('Footer'), 'footer');
  check(byName('Genérico') && !all.some(n => /css-1x2y3z/.test(n.name)), 'CSS-in-JS hashes never become names');
  check(byName('© Acme'), 'text layers are named by their content');
  console.log(fails ? fails + ' failure(s)' : 'all passed');
  process.exit(fails ? 1 : 0);
})();
