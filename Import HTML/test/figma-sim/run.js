#!/usr/bin/env node
'use strict';
/*
 * Figma-faithful end-to-end test battery for easyHTML.
 *
 *   node "Import HTML/test/figma-sim/run.js" [filtro] [--out DIR] [--strict]
 *
 * Every case drives the real ui.html (Chromium, plugin iframe with origin
 * "null") and the real code.js (simulated Figma sandbox with rules measured on
 * real Figma). Besides the case's own assertions, every case fails when:
 *   - the import ends in an error or creates nothing,
 *   - code.js throws an uncaught error / the UI has a page error,
 *   - Figma would have rejected an API write the plugin made (even when the
 *     plugin swallowed it), unless the rejection is listed as expected.
 * Writes report.json and report.md to --out (default: OS temp dir).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, openPlugin, chromium } = require('./harness');
const { makeFixtures } = require('./fixtures');

const args = process.argv.slice(2);
const OUT = args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(os.tmpdir(), 'easyhtml-figma-sim');
const FILTER = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--out');
fs.mkdirSync(OUT, { recursive: true });

// ── helpers over the simulated document ────────────────────────────────────
function all(sim) { const out = []; const walk = n => { out.push(n); (n._children || []).forEach(walk); }; walk(sim.page); return out; }
const texts = sim => all(sim).filter(n => n.type === 'TEXT').map(n => n._chars);
const hasText = (sim, re) => texts(sim).some(t => re.test(t));
const imagePaints = sim => all(sim).reduce((a, n) => a + (n._p.fills || []).filter(p => p.type === 'IMAGE').length, 0);
const placeholders = sim => all(sim).filter(n => n.type === 'RECTANGLE' && /^\[IMG\]/.test(n._p.name) && !(n._p.fills || []).some(p => p.type === 'IMAGE'));
const byName = (sim, re) => all(sim).filter(n => re.test(n._p.name));
const plugin = s => s.sim;

const CASES = [];
const add = (c) => CASES.push(c);
const SETTINGS = (base, extra) => Object.assign({ tokens: true, components: true, hover: true, cleanPage: true }, extra || {});

// ── 1. Entradas ────────────────────────────────────────────────────────────
add({ name: 'colar-html', group: 'Entradas', title: 'Colar HTML no campo de texto',
  async run(s, b) { await s.paste(fs.readFileSync(path.join(b.FIX, 'basic.html'), 'utf8')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Título/), 'texto "Título" ausente'); ctx.expect(sim.variables.size > 0, 'nenhuma variável criada'); } });
add({ name: 'colar-html+css', group: 'Entradas', title: 'Colar HTML + CSS separado',
  async run(s) { await s.paste('<div class="x">Com CSS à parte</div>', '.x{color:#ff0000;padding:20px;background:#eee}'); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /CSS à parte/), 'texto ausente'); ctx.expect(all(sim).some(n => (n._p.fills || []).some(p => p.type === 'SOLID' && Math.abs(p.color.r - 0.933) < 0.01)), 'fundo #eee do CSS colado não aplicado'); } });
add({ name: 'tokens-numericos-listas', group: 'Conteúdo', title: 'Variáveis numéricas, borda tracejada, text-shadow e listas nativas',
  settings: () => ({ pixelPerfect: false }),
  async run(s) { await s.paste(
    '<div class="card"><h2 class="sh">Sombra</h2><ul><li>Um</li><li>Dois</li></ul><ol><li>Primeiro</li><li>Segundo</li></ol><div class="dash">Tracejado</div><div class="dot">Pontilhado</div></div>',
    '*{margin:0}:root{--space-md:24px;--gap-sm:12px;--radius-lg:16px;--brand:#3355ff}.card{display:flex;flex-direction:column;gap:var(--gap-sm);padding:var(--space-md);border-radius:var(--radius-lg);background:var(--brand)}' +
    '.sh{text-shadow:2px 3px 4px rgba(0,0,0,.5)}.dash{border:2px dashed #000;padding:8px}.dot{border:3px dotted #f00;padding:8px}'); },
  check(sim, res, ctx) {
    const floats = Array.from(sim.variables.values()).filter(v => v.resolvedType === 'FLOAT');
    const fv = nm => floats.find(v => v.name === nm);
    ctx.expect(fv('space-md') && fv('gap-sm') && fv('radius-lg'), 'variáveis FLOAT ausentes: ' + floats.map(v => v.name).join(','));
    const bound = (field, nm) => all(sim).some(n => n._p.boundVariables && n._p.boundVariables[field] && fv(nm) && n._p.boundVariables[field].id === fv(nm).id);
    ctx.expect(bound('paddingLeft', 'space-md'), 'padding não ligado a space-md');
    ctx.expect(bound('itemSpacing', 'gap-sm'), 'gap não ligado a gap-sm');
    ctx.expect(bound('topLeftRadius', 'radius-lg'), 'raio não ligado a radius-lg');
    const dash = all(sim).find(n => /dash|Tracejado/i.test(n._p.name) && (n._p.dashPattern || []).length);
    ctx.expect(dash && dash._p.dashPattern[0] === 6 && dash._p.dashPattern[1] === 4, 'borda tracejada sem dashPattern [6,4]');
    ctx.expect(all(sim).some(n => (n._p.dashPattern || [])[0] === 3 && n._p.strokeCap === 'ROUND'), 'borda pontilhada sem dashPattern [3,3] + ROUND');
    const sh = all(sim).find(n => n.type === 'TEXT' && /Sombra/.test(n._chars));
    ctx.expect(sh && (sh._p.effects || []).some(e => e.type === 'DROP_SHADOW' && e.offset.y === 3), 'text-shadow não virou DROP_SHADOW');
    const list = t => all(sim).find(n => n.type === 'TEXT' && n._chars === t);
    const ul = list('Um\nDois'), ol = list('Primeiro\nSegundo');
    ctx.expect(ul && ul._runs.every(r => r.listOptions && r.listOptions.type === 'UNORDERED'), 'ul não virou lista UNORDERED: ' + texts(sim).join(' | '));
    ctx.expect(ol && ol._runs.every(r => r.listOptions && r.listOptions.type === 'ORDERED'), 'ol não virou lista ORDERED');
  } });
add({ name: 'arquivo-html', group: 'Entradas', title: 'Arquivo .html',
  async run(s, b) { await s.file(path.join(b.FIX, 'basic.html')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Card 3/), 'texto ausente'); } });
add({ name: 'arquivo-zip', group: 'Entradas', title: 'Arquivo .zip com CSS e imagens relativas',
  async run(s, b) { await s.file(path.join(b.FIX, 'bundle.zip')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Página do zip/), 'texto do zip ausente'); ctx.expect(imagePaints(sim) >= 2, 'imagens relativas do zip não importadas (' + imagePaints(sim) + ')'); } });
add({ name: 'arquivo-mhtml', group: 'Entradas', title: 'Arquivo .mhtml (página salva pelo Chrome)',
  async run(s, b) { await s.file(path.join(b.FIX, 'saved.mhtml')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Título/), 'texto ausente'); ctx.expect(imagePaints(sim) >= 1, 'imagem embutida no mhtml não importada'); } });
add({ name: 'arquivo-eml', group: 'Entradas', title: 'E-mail .eml (multipart, quoted-printable, imagem cid:)',
  async run(s, b) { await s.file(path.join(b.FIX, 'newsletter.eml')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Newsletter ✓/), 'quoted-printable/UTF-8 não decodificado: ' + texts(sim).join(' | ').slice(0, 120)); ctx.expect(hasText(sim, /Olá, João/), 'acentos'); ctx.expect(imagePaints(sim) >= 1, 'imagem cid: não importada'); } });
add({ name: 'arquivo-pdf', group: 'Entradas', title: 'PDF de 2 páginas', timeout: 120000,
  async run(s, b) { await s.file(path.join(b.FIX, 'report.pdf')); },
  check(sim, res, ctx) { ctx.expect(res.count === 2, 'esperava 2 frames, veio ' + res.count); ctx.expect(hasText(sim, /Relatório/), 'texto do PDF ausente'); } });
add({ name: 'captura-extensao', group: 'Entradas', title: 'Captura da extensão (.easyhtml.json)',
  async run(s, b) { await s.file(path.join(b.FIX, 'capture.easyhtml.json')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Olá, usuário/), 'texto ausente'); ctx.expect(imagePaints(sim) >= 1, 'imagem data: ausente'); } });
add({ name: 'link-com-cors', group: 'Entradas', title: 'Link de site com CORS liberado',
  async run(s, b) { await s.url(b.base + '/cors/basic.html'); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Título/), 'texto ausente'); ctx.expect(imagePaints(sim) >= 1, 'imagem ausente'); } });
add({ name: 'link-sem-cors-sem-proxy', group: 'Entradas', title: 'Link de site sem CORS e sem proxy (maioria dos sites)', expectError: true,
  async run(s, b) { await s.url(b.base + '/nocors/basic.html'); },
  check(sim, res, ctx, s) { ctx.expect(/ajudante|proxy/i.test(ctx.label), 'mensagem de erro não orienta a ligar o ajudante local: ' + ctx.label); } });
add({ name: 'link-sem-cors-com-proxy', group: 'Entradas', title: 'Link sem CORS com proxy configurado', settings: b => ({ proxy: b.base + '/proxy?url=' }),
  async run(s, b) { await s.url(b.base + '/nocors/images.html'); },
  check(sim, res, ctx) { ctx.expect(imagePaints(sim) >= 5, 'poucas imagens via proxy: ' + imagePaints(sim)); } });
add({ name: 'link-redirect-proxy', group: 'Entradas', title: 'Link com redirecionamento (proxy devolve X-Final-Url)', settings: b => ({ proxy: b.base + '/proxy?url=' }),
  async run(s, b) { await s.url(b.base + '/redirect?to=' + encodeURIComponent('/nocors/basic.html')); },
  check(sim, res, ctx) { ctx.expect(hasText(sim, /Título/), 'texto ausente'); } });
add({ name: 'link-404', group: 'Entradas', title: 'Link que responde 404', expectError: true, settings: b => ({ proxy: b.base + '/proxy?url=' }),
  async run(s, b) { await s.url(b.base + '/cors/nao-existe.html'); },
  check(sim, res, ctx) { ctx.expect(/404/.test(ctx.label), 'erro não menciona 404: ' + ctx.label); } });
add({ name: 'link-sem-esquema', group: 'Entradas', title: 'Link digitado sem https:// (127.0.0.1:porta/…)', expectError: true,
  async run(s, b) { await s.url(b.base.replace('http://', '') + '/cors/basic.html'); },
  check(sim, res, ctx) { ctx.note('normalizeUrl põe https:// na frente; servidor local é http, então falha como esperado: ' + ctx.label.slice(0, 80)); } });
add({ name: 'lote-links', group: 'Entradas', title: 'Lote: vários links de uma vez', settings: b => ({ proxy: b.base + '/proxy?url=' }), timeout: 180000, custom: true,
  async run(s, b) {
    await s.frame.click('#card-url');
    await s.frame.fill('#url-input', [b.base + '/cors/basic.html', b.base + '/nocors/hover.html', b.base + '/cors/nao-existe.html'].join('\n'));
    await s.frame.click('#url-go');
    await s.frame.waitForSelector('#bulk-go:not([disabled])', { timeout: 10000 });
    await s.frame.click('#bulk-go');
    const t0 = Date.now();
    while (Date.now() - t0 < 170000) {
      const done = await s.frame.evaluate(() => !document.getElementById('bulk-cancel') || document.getElementById('bulk-cancel').hidden);
      if (done && s.sim.uiOut.filter(m => m.type === 'done').length >= 2) break;
      await new Promise(r => setTimeout(r, 300));
    }
    await s.pending();
  },
  check(sim, res, ctx) {
    const sections = all(sim).filter(n => n.type === 'SECTION' && n._parent === sim.page);
    ctx.expect(sections.length >= 2, 'esperava 2 seções (2 páginas boas), veio ' + sections.length);
  } });
add({ name: 'reimportar', group: 'Entradas', title: 'Re-importar a seleção (troca no lugar)', custom: true,
  async run(s, b) {
    await s.paste(fs.readFileSync(path.join(b.FIX, 'basic.html'), 'utf8'));
    await s.waitReady(); const r1 = await s.importNow();
    const firstId = r1.nodeId;
    const node = await s.sim.figma.getNodeByIdAsync(firstId);
    s.sim.figma.currentPage.selection = [node];
    s.sim.emit('selectionchange');
    await s.frame.waitForSelector('#reimport-btn', { state: 'visible', timeout: 5000 });
    if (await s.frame.isVisible('#modal-ok')) await s.frame.click('#modal-ok');
    const before = s.sim.uiOut.length;
    await s.frame.click('#reimport-btn');
    const t0 = Date.now();
    while (!s.sim.uiOut.slice(before).some(m => m.type === 'done' || m.type === 'error') && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 100));
    await s.pending();
    s._res = s.sim.uiOut.slice(before).find(m => m.type === 'done' || m.type === 'error');
    s._firstId = firstId;
  },
  check(sim, res, ctx, s) {
    ctx.expect(s._res && s._res.type === 'done', 're-import não terminou: ' + JSON.stringify(s._res || null).slice(0, 200));
    ctx.expect(s._res && s._res.replaced, 'não substituiu o nó antigo');
    const tops = sim.page._children.filter(n => n.type !== 'SECTION' || !/Hover/.test(n._p.name));
    ctx.expect(tops.length === 1, 'esperava 1 import na página, há ' + tops.length + ': ' + tops.map(n => n._p.name).join(', '));
    ctx.expect(sim.variables.size > 0 && Array.from(sim.variables.values()).every(v => !/-2$/.test(v.name)), 'variáveis duplicadas na re-importação: ' + Array.from(sim.variables.values()).map(v => v.name).join(', '));
  } });
add({ name: 'melhorar-importacao', group: 'Entradas', title: 'Melhorar importação (imagens em alta resolução)', custom: true,
  async run(s, b) {
    await s.url(b.base + '/cors/images.html');
    await s.waitReady(); const r1 = await s.importNow();
    s.sim.figma.currentPage.selection = [await s.sim.figma.getNodeByIdAsync(r1.nodeId)];
    const before = s.sim.uiOut.length;
    await s.sim.context.startEnhance(false);
    const t0 = Date.now();
    while (!s.sim.uiOut.slice(before).some(m => m.type === 'enhance-finished') && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 100));
    await s.pending();
    s._res = r1; s._enh = s.sim.notifications.slice(-1)[0];
  },
  check(sim, res, ctx, s) { ctx.expect(/Imagens: \d+ melhorada/.test(s._enh || ''), 'não terminou: ' + s._enh); ctx.info(s._enh); } });
add({ name: 'acao-rapida-url', group: 'Entradas', title: 'Ação rápida (parâmetro "Link da página")', custom: true,
  open: b => ({ parameters: { url: b.base + '/cors/basic.html' } }),
  async run(s) { const t0 = Date.now(); while (!s.sim.uiOut.some(m => m.type === 'done' || m.type === 'error') && Date.now() - t0 < 90000) await new Promise(r => setTimeout(r, 200)); await s.pending(); s._res = s.sim.uiOut.find(m => m.type === 'done' || m.type === 'error'); },
  check(sim, res, ctx, s) { ctx.expect(s._res && s._res.type === 'done', 'ação rápida não importou sozinha'); } });
add({ name: 'viewports-3', group: 'Entradas', title: 'Desktop + tablet + mobile de uma vez', settings: () => ({ viewports: ['desktop', 'tablet', 'mobile'] }),
  async run(s, b) { await s.url(b.base + '/cors/basic.html'); },
  check(sim, res, ctx) { ctx.expect(res.count === 3, 'esperava 3 frames, veio ' + res.count); } });
add({ name: 'tema-claro-escuro', group: 'Entradas', title: 'Tema claro + escuro (plano Starter: 1 modo)', settings: () => ({ theme: 'both' }),
  async run(s, b) { await s.url(b.base + '/cors/darkmode.html'); },
  check(sim, res, ctx) {
    ctx.expect(res.count === 2, 'esperava 2 frames, veio ' + res.count);
    const coll = Array.from(sim.collections.values())[0];
    ctx.expect(coll && coll.modes.length === 1, 'modos: ' + (coll && coll.modes.length));
    ctx.expect(res.summary && res.summary.darkModeError, 'limite de modos não foi reportado ao usuário');
  } });

// ── 2. Edge cases de conteúdo ──────────────────────────────────────────────
const pageCase = (name, title, file, check, extra) => add(Object.assign({ name, group: 'Conteúdo', title, async run(s, b) { await s.url(b.base + '/cors/' + file); }, check }, extra || {}));
pageCase('grid-nativo', 'CSS grid de 3 colunas com item ocupando 2 colunas vira grid nativo', 'grid.html', (sim, res, ctx) => {
  const g = all(sim).find(n => n._p.layoutMode === 'GRID');
  ctx.expect(!!g, 'nenhum frame com layoutMode GRID');
  if (!g) return;
  ctx.expect(g._p.gridColumnCount === 3 && g._p.gridRowCount === 2, 'trilhas: ' + g._p.gridColumnCount + 'x' + g._p.gridRowCount);
  ctx.expect((g._p.gridColumnSizes || []).every(t => t.type === 'FLEX'), 'colunas 1fr deveriam ser FLEX: ' + JSON.stringify(g._p.gridColumnSizes));
  ctx.expect(g._p.gridColumnGap === 24 && g._p.gridRowGap === 16, 'gaps: ' + g._p.gridColumnGap + '/' + g._p.gridRowGap);
  const pos = g._children.map(c => c._grid ? [c._grid.r, c._grid.c, c._grid.rs, c._grid.cs].join(',') : '-').join(' ');
  ctx.expect(pos === '0,0,1,1 0,1,1,2 1,0,1,1 1,1,1,1 1,2,1,1', 'posições: ' + pos);
}, { settings: () => ({ pixelPerfect: false }) });
pageCase('imagens-formatos', 'Imagens: png/jpg/webp/svg/gif/bmp/4096+/mime errado/sem CORS/404/data:/picture/srcset/background', 'images.html', (sim, res, ctx) => {
  const ph = placeholders(sim).map(n => n._p.name);
  ctx.expect(imagePaints(sim) >= 11, 'imagens importadas: ' + imagePaints(sim));
  ctx.info('placeholders: ' + (ph.join(', ') || 'nenhum'));
  ctx.expect(!ph.some(n => /logo\.svg/.test(n)), '<img src=*.svg> virou placeholder cinza');
  ctx.expect(!ph.some(n => /huge/.test(n)), 'imagem 6000px virou placeholder');
  ctx.expect(!ph.some(n => /mislabeled/.test(n)), 'webp servido como image/png virou placeholder');
  ctx.expect(!ph.some(n => /bitmap\.bmp/.test(n)), 'bmp virou placeholder');
});
pageCase('gradientes', 'Gradientes fora de 0–100%, duas posições, px, conic, cores P3/oklch, texto gradiente', 'gradients.html', (sim, res, ctx) => {
  const frames = n => byName(sim, n);
  for (const id of ['over', 'twopos', 'px', 'radial', 'multi', 'calc']) {
    const f = all(sim).find(n => n.type === 'FRAME' && (n._p.name || '').includes(id)) || null;
    ctx.info(id + ': ' + (f ? (f._p.fills || []).map(p => p.type).join('+') : 'frame não achado'));
  }
  ctx.expect(all(sim).filter(n => (n._p.fills || []).some(p => /^GRADIENT/.test(p.type))).length >= 6, 'gradientes perdidos: ' + all(sim).filter(n => (n._p.fills || []).some(p => /^GRADIENT/.test(p.type))).length);
});
pageCase('midia', 'Mídia: <img> .svg/data:svg viram vetor, ícone de fonte vira imagem, object/background-position, conic, clip-path circle', 'media.html', (sim, res, ctx) => {
  const nodes = all(sim);
  ctx.expect(nodes.filter(n => n.type === 'VECTOR').length >= 3, '<img src=*.svg>/data:svg não viraram vetor');
  const fontTexts = nodes.filter(n => n.type === 'TEXT' && n._runs.some(r => /Awesome|Material/.test(r.fontName.family) || /home/.test(n._chars)));
  ctx.expect(!fontTexts.length, 'ícone de fonte virou texto: ' + fontTexts.map(n => n._chars).join(','));
  const crops = nodes.filter(n => (n._p.fills || []).some(p => p.type === 'IMAGE' && p.scaleMode === 'CROP' && p.imageTransform));
  ctx.expect(crops.length >= 2, 'object-position/background-position não viraram CROP: ' + crops.length);
  ctx.expect(nodes.some(n => (n._p.fills || []).some(p => p.type === 'GRADIENT_ANGULAR')), 'conic-gradient não virou GRADIENT_ANGULAR');
  const av = nodes.find(n => n.type === 'RECTANGLE' && n._p.width === 80 && n._p.height === 80);
  ctx.expect(av && (av._p.topLeftRadius >= 40 || av._p.cornerRadius >= 40), 'clip-path:circle() não virou raio: ' + (av && JSON.stringify([av._p.cornerRadius, av._p.topLeftRadius])));
});
pageCase('texto-idiomas', 'Unicode, RTL, CJK, tailandês, hindi, emoji, fontes ausentes, line-clamp, tamanhos 0/0.4px, links js:/relativo', 'text.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /مرحبا/), 'árabe ausente'); ctx.expect(hasText(sim, /日本語/), 'japonês ausente'); ctx.expect(hasText(sim, /👩🏽‍💻/), 'emoji ausente');
  const fonts = new Set(); all(sim).filter(n => n.type === 'TEXT').forEach(n => n._runs.forEach(r => fonts.add(r.fontName.family)));
  ctx.info('fontes usadas: ' + Array.from(fonts).join(', '));
  ctx.expect(fonts.has('Noto Sans Arabic') && fonts.has('Noto Sans JP'), 'fallback de script não aplicado');
  ctx.expect(res.summary && res.summary.fontSubstitutions && Object.keys(res.summary.fontSubstitutions).length > 0, 'substituições de fonte não reportadas');
}, { settings: () => ({ hyperlinks: true }) });
pageCase('html-malformado', 'HTML malformado (tags abertas, entidades inválidas, document.write)', 'malformed.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /Parágrafo sem fechar/), 'texto ausente'); ctx.expect(hasText(sim, /linha 2/), 'tabela sem fechar perdida');
  const f = all(sim).find(n => n.type === 'TEXT' && /Parágrafo/.test(n._chars)); ctx.expect(f && f._runs[0].fontName.family === 'Noto Serif', 'página sem font-family (serif do navegador) virou ' + (f && f._runs[0].fontName.family));
});
pageCase('svg', 'SVG inline: <use> local/xlink/externo, currentColor, &nbsp;, foreignObject, %, filtros, 0 e 20000px', 'svg.html', (sim, res, ctx) => {
  ctx.info('avisos: ' + sim.warnings.filter(w => /svg/i.test(w)).join(' | '));
  const emptyUse = sim.warnings.filter(w => /local <use>/.test(w)).length;
  ctx.expect(emptyUse === 0, emptyUse + ' ícone(s) <use href="#id"> ficaram vazios (sprite local não embutido)');
  ctx.expect(!sim.warnings.some(w => /external sprite/.test(w)), 'ícone de sprite externo (<use href="sprite.svg#id">) ficou vazio');
});
pageCase('layout-css', 'Sticky/fixed, flex-grow fracionário, grid span, scroll, transform, pseudo, blur/blend, sombras, outline, tabela, form, canvas, video, iframe', 'layout.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /depois/), '::after com texto perdido'); ctx.expect(hasText(sim, /Seção 2/), 'texto ausente');
  ctx.expect(imagePaints(sim) >= 2, 'canvas/poster de vídeo não viraram imagem: ' + imagePaints(sim));
  ctx.expect(all(sim).some(n => n.type === 'RECTANGLE' && n._p.width === 20 && n._p.height === 20), '::before decorativo (quadrado 20×20) perdido');
}, { settings: () => ({ pixelPerfect: false }) });
pageCase('layout-css-pixel', 'Mesma página em modo Pixel Perfect', 'layout.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /Seção 2/), 'texto ausente'); ctx.expect(hasText(sim, /depois/), '::after com texto perdido');
}, { settings: () => ({ pixelPerfect: true }) });
pageCase('tokens-nomes', 'Variáveis CSS com nomes que o Figma recusa (., $, vazio, //, duplicados)', 'tokens.html', (sim, res, ctx) => {
  const names = Array.from(sim.variables.values()).map(v => v.name);
  ctx.info('variáveis: ' + names.join(', '));
  ctx.expect(names.length >= 9, 'tokens perdidos: só ' + names.length + ' variáveis');
});
pageCase('pagina-pesada', 'Página pesada estilo apple.com (~1500 nós, sticky, picture/webp, 600 links)', 'heavy.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /Produto 23/), 'conteúdo do fim da página ausente'); ctx.expect(imagePaints(sim) >= 20, '<img> absoluta dentro de <picture> perdida: ' + imagePaints(sim) + ' imagens'); ctx.expect(all(sim).length > 800, 'poucos nós: ' + all(sim).length);
}, { timeout: 240000 });
pageCase('spa-js', 'SPA: conteúdo criado por JS (600 ms) e por fetch', 'spa.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /Renderizado por JS/), 'conteúdo do JS não esperado'); ctx.expect(hasText(sim, /dados via fetch/), 'conteúdo do fetch não esperado');
});
pageCase('fontes-web', '@font-face com/sem CORS, pilhas do sistema, pesos ausentes, CSS externo sem CORS', 'fonts.html', (sim, res, ctx) => {
  ctx.expect(hasText(sim, /CSS externo sem CORS/), 'texto ausente');
  const ext = all(sim).find(n => n.type === 'TEXT' && /CSS externo/.test(n._chars));
  ctx.expect(ext && ext._runs.some(r => r.fills && r.fills[0] && r.fills[0].color && r.fills[0].color.r > 0.8), 'CSS externo (sem CORS) não aplicado à cor');
  const os = all(sim).find(n => n.type === 'TEXT' && /Open Sans 600/.test(n._chars));
  ctx.expect(os && os._runs[0].fontName.style === 'SemiBold', 'Open Sans 600 deveria usar o estilo "SemiBold" que existe: ' + (os && JSON.stringify(os._runs[0].fontName)));
});
pageCase('hover', 'Estados :hover viram component set + protótipo', 'hover.html', (sim, res, ctx) => {
  ctx.expect(all(sim).some(n => n.type === 'COMPONENT_SET'), 'nenhum component set de hover');
});
pageCase('componentes-variantes', 'Cards repetidos viram componente; botões com modificador viram variantes', 'components.html', (sim, res, ctx) => {
  const comps = all(sim).filter(n => n.type === 'COMPONENT'), insts = all(sim).filter(n => n.type === 'INSTANCE');
  ctx.expect(comps.length > 0, 'nenhum componente criado');
  ctx.expect(insts.length >= 4, 'poucas instâncias: ' + insts.length);
  const set = all(sim).find(n => n.type === 'COMPONENT_SET');
  ctx.expect(set && set._children.length >= 2, 'nenhum component set de variantes (btn--primary/btn--ghost)');
  ctx.expect(set && set._children.some(c => /Variant=Primary/.test(c._p.name)) && set._children.some(c => /Variant=Ghost/.test(c._p.name)), 'variantes sem nome Variant=Primary/Ghost: ' + (set ? set._children.map(c => c._p.name).join(', ') : '-'));
  ctx.expect(all(sim).some(n => n._p.propDefs && Object.keys(n._p.propDefs).length), 'nenhuma propriedade de texto no componente');
  ctx.expect(hasText(sim, /Plano Equipe/) && hasText(sim, /Saiba mais/), 'texto das instâncias perdido');
});
pageCase('formularios', 'select, checkbox/radio, range/date/color/file, ::placeholder, :focus/:disabled', 'forms.html', (sim, res, ctx) => {
  const nodes = all(sim);
  ctx.expect(hasText(sim, /Segunda opção/), 'opção selecionada do <select> ausente');
  ctx.expect(nodes.some(n => n._p.name === 'chevron'), 'seta do <select> ausente');
  ctx.expect(nodes.some(n => n._p.name === 'swatch'), 'amostra do input color ausente');
  ctx.expect(hasText(sim, /Nenhum arquivo escolhido/), 'texto do input file ausente');
  ctx.expect(hasText(sim, /2026-01-02/), 'valor do input date ausente');
  const ph = nodes.find(n => n.type === 'TEXT' && /Seu e-mail/.test(n._chars));
  const c = ph && ph._runs[0].fills && ph._runs[0].fills[0] && ph._runs[0].fills[0].color;
  ctx.expect(c && c.g > 0.4 && c.r < 0.1, '::placeholder sem a cor do CSS: ' + JSON.stringify(c));
  const vs = nodes.filter(n => n.type === 'COMPONENT' && /^State=/.test(n._p.name)).map(n => n._p.name);
  ctx.expect(vs.includes('State=Focus'), 'variante Focus ausente: ' + vs.join(', '));
  ctx.expect(vs.includes('State=Disabled'), 'variante Disabled ausente: ' + vs.join(', '));
});
pageCase('aninhamento-400', 'Aninhamento de 400 níveis', 'deep.html', (sim, res, ctx) => { ctx.expect(hasText(sim, /fundo/), 'texto do fundo perdido'); });
pageCase('pagina-vazia', 'Página vazia', 'empty.html', (sim, res, ctx) => { ctx.note('resultado: ' + res.count + ' frame(s)'); }, { allowEmpty: true });
pageCase('ancoras-links', 'Âncoras (#id) e links entre páginas viram protótipo', 'anchors.html', (sim, res, ctx) => {
  const reacts = all(sim).filter(n => (n._p.reactions || []).length);
  ctx.expect(reacts.length >= 1, 'nenhuma interação de protótipo criada');
});

// ── runner ─────────────────────────────────────────────────────────────────
const EXPECTED_REJECTIONS = [
  // Figma recusa e o plugin já trata como esperado (fallbacks documentados):
  /Limited to 1 modes only/,                      // plano Starter: o plugin reporta darkModeError
  /no libraries in the simulator/,                // simulador sem bibliotecas de equipe
];

(async () => {
  const server = await startServer();
  const browser = await chromium.launch();
  const b = { base: server.base, FIX: require('./harness').FIX };
  await makeFixtures(browser, server.base);
  const results = [];
  for (const c of CASES) {
    if (FILTER && !FILTER.split(',').some(f => c.name.includes(f))) continue;
    const t0 = Date.now();
    const issues = [], infos = [];
    const ctx = { expect: (ok, msg) => { if (!ok) issues.push(msg); }, info: m => infos.push(m), note: m => infos.push(m), label: '' };
    let s = null, res = null;
    try {
      s = await openPlugin(browser, server, Object.assign({ settings: SETTINGS(b, c.settings ? c.settings(b) : {}) }, c.open ? c.open(b) : {}));
      await Promise.race([
        (async () => {
          await c.run(s, b);
          if (!c.custom) {
            const label = await s.waitReady(c.timeout || 90000);
            ctx.label = label;
            if (c.expectError) return;
            if (!/prontos/.test(label)) { issues.push('parse falhou: ' + label); return; }
            res = await s.importNow(c.timeout || 120000);
          }
        })(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout do caso')), (c.timeout || 120000) + 60000)),
      ]);
      if (c.custom) res = s._res || s.sim.uiOut.filter(m => m.type === 'done').pop() || null;
      if (!c.expectError && !c.custom) {
        if (!res) issues.push('import não terminou');
        else if (res.type === 'error') issues.push('import terminou com erro: ' + res.text);
        else if (!res.count && !c.allowEmpty) issues.push('import não criou nenhum frame');
      }
      if (c.check) c.check(s.sim, res || {}, ctx, s);
      const sim = s.sim;
      if (sim.uncaught && sim.uncaught.length) issues.push('erro não tratado no code.js: ' + sim.uncaught[0].slice(0, 200));
      const pageErrs = s.logs.filter(l => /^pageerror/.test(l));
      if (pageErrs.length) infos.push('erros de JS na UI: ' + pageErrs.slice(0, 3).join(' | '));
      const rej = sim.rejections.filter(r => !EXPECTED_REJECTIONS.some(re => re.test(r.message)));
      const grouped = {};
      for (const r of rej) { const k = r.op + ': ' + r.message.replace(/\d+:\d+/g, 'N').slice(0, 140) + (r.where ? ' @ ' + r.where.replace(/.*code\.js:/, 'code.js:').replace(/\)$/, '') : ''); grouped[k] = (grouped[k] || 0) + 1; }
      for (const [k, n] of Object.entries(grouped)) issues.push('Figma recusaria (' + n + '×) ' + k);
      const errLogs = sim.console.filter(l => l.lvl === 'error' || l.lvl === 'warn').map(l => l.text.slice(0, 160));
      if (errLogs.length) infos.push('console do plugin: ' + Array.from(new Set(errLogs)).slice(0, 4).join(' | '));
      infos.push('nós: ' + all(sim).length + ', imagens: ' + imagePaints(sim) + ', variáveis: ' + sim.variables.size + ', estilos: ' + sim.styles.size);
      if (s.blocked.length) infos.push('rede externa bloqueada no teste: ' + Array.from(new Set(s.blocked.map(u => new URL(u).host))).join(', '));
      fs.writeFileSync(path.join(OUT, c.name + '.tree.json'), JSON.stringify(sim.tree(), null, 1).slice(0, 3e6));
      await s.page.screenshot({ path: path.join(OUT, c.name + '.png') }).catch(() => {});
    } catch (e) {
      issues.push('falha do caso: ' + (e && e.message || e));
    }
    if (s) await s.page.close().catch(() => {});
    const r = { name: c.name, group: c.group, title: c.title, ok: !issues.length, issues, infos, ms: Date.now() - t0 };
    results.push(r);
    console.log((r.ok ? 'PASS ' : 'FAIL ') + c.name + ' (' + r.ms + ' ms)');
    issues.forEach(i => console.log('   ✗ ' + i));
    infos.forEach(i => console.log('   · ' + i.slice(0, 300)));
  }
  await browser.close();
  server.srv.close();
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(results, null, 2));
  const md = ['| Caso | Grupo | Resultado | Detalhes |', '|---|---|---|---|'].concat(results.map(r => `| ${r.title} | ${r.group} | ${r.ok ? 'passou' : 'falhou'} | ${(r.issues.join('; ') || r.infos[0] || '').replace(/\|/g, '/').slice(0, 300)} |`));
  fs.writeFileSync(path.join(OUT, 'report.md'), md.join('\n') + '\n');
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} casos passaram. Relatório: ${OUT}`);
  process.exit(failed ? 1 : 0);
})();
