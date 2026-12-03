'use strict';
/*
 * Generates the test pages and assets into test/figma-sim/fixtures/ (ignored
 * by git). Images are produced by Chromium's canvas encoder so nothing beyond
 * Playwright is needed.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { FIX } = require('./harness');

function crc32(b) { let c, crc = 0xffffffff; for (let n = 0; n < b.length; n++) { c = (crc ^ b[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }

/** Tiny ZIP writer (deflate) for the .zip fixture. */
function zip(entries) {
  const locals = [], centrals = []; let off = 0;
  for (const [name, data0] of entries) {
    const data = Buffer.isBuffer(data0) ? data0 : Buffer.from(data0);
    const comp = zlib.deflateRawSync(data);
    const nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    locals.push(lh, nm, comp);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    centrals.push(ch, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat(locals.concat([cd, end]));
}

function bmp(w, h) {
  const row = Math.ceil(w * 3 / 4) * 4, size = 54 + row * h, b = Buffer.alloc(size);
  b.write('BM'); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = 54 + y * row + x * 3; b[o] = 200; b[o + 1] = 80; b[o + 2] = 30; }
  return b;
}

async function canvasImage(page, w, h, type, quality) {
  const b64 = await page.evaluate(async ({ w, h, type, quality }) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, w, h); gr.addColorStop(0, '#ff5a5f'); gr.addColorStop(1, '#3d5afe');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.fillStyle = '#fff'; g.font = Math.max(10, Math.round(h / 6)) + 'px sans-serif'; g.fillText(w + '×' + h, 10, h / 2);
    const blob = await new Promise(r => c.toBlob(r, type, quality));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { b64: btoa(s), type: blob.type };
  }, { w, h, type, quality });
  return { buf: Buffer.from(b64.b64, 'base64'), type: b64.type };
}

const GIF_1x1 = Buffer.from('R0lGODlhAQABAIAAAP8AAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

async function makeFixtures(browser, base) {
  fs.rmSync(FIX, { recursive: true, force: true });
  fs.mkdirSync(FIX, { recursive: true });
  const w = (rel, data) => { const f = path.join(FIX, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  const page = await browser.newPage();
  await page.goto(base + '/__host');

  const png = await canvasImage(page, 320, 180, 'image/png');
  const jpg = await canvasImage(page, 640, 360, 'image/jpeg', 0.8);
  const webp = await canvasImage(page, 400, 300, 'image/webp', 0.8);
  const huge = await canvasImage(page, 6000, 2500, 'image/png');
  w('img/photo.png', png.buf); w('img/photo.jpg', jpg.buf); w('img/photo.webp', webp.buf); w('img/huge.png', huge.buf);
  w('img/photo-mislabeled.png', webp.buf);          // WebP bytes served as image/png (CDNs do this)
  w('img/pixel.gif', GIF_1x1); w('img/bitmap.bmp', bmp(60, 40));
  w('img/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40"><rect width="120" height="40" rx="8" fill="#0d99ff"/><circle cx="20" cy="20" r="10" fill="#fff"/></svg>');
  w('img/sprite.svg', '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="star" viewBox="0 0 24 24"><path d="M12 2l3 7h7l-6 4 2 8-6-5-6 5 2-8-6-4h7z"/></symbol></svg>');
  w('css/site.css', '.ext{color:#e91e63;font-weight:700;padding:12px;border:2px solid #e91e63;border-radius:8px}.ext::after{content:" ✓";color:#4caf50}');
  w('fonts/README.txt', 'no binary font: @font-face points here to simulate a failed font download');

  const A = (p, cors = true) => base + (cors ? '/cors/' : '/nocors/') + p;

  // ── pages ───────────────────────────────────────────────────────────────
  const pages = {};
  pages.basic = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Página básica</title>
<style>:root{--brand:#0d99ff;--ink:#1e1e1e}body{margin:0;font-family:Inter,system-ui,sans-serif;color:var(--ink)}
.hero{display:flex;gap:24px;padding:40px;background:linear-gradient(135deg,#fff 0%,#e3f2fd 100%)}
.card{flex:1;padding:16px;border-radius:12px;background:#fff;box-shadow:0 4px 12px rgba(0,0,0,.12)}
.btn{display:inline-block;padding:10px 18px;border-radius:8px;background:var(--brand);color:#fff;text-decoration:none}
.btn:hover{background:#0a7acc}</style></head><body>
<header class="hero"><div class="card"><h1>Título</h1><p>Texto <b>negrito</b> e <i>itálico</i>.</p><a class="btn" href="https://exemplo.com/a">Ação</a></div>
<div class="card"><h2>Card 2</h2><p>Outro card</p><a class="btn" href="https://exemplo.com/b">Ação</a></div>
<div class="card"><h2>Card 3</h2><p>Mais um</p><a class="btn" href="https://exemplo.com/c">Ação</a></div></header>
<main style="padding:40px"><img src="${A('img/photo.png')}" width="320" height="180" alt="foto"></main></body></html>`;

  pages.images = `<!DOCTYPE html><html><head><title>Imagens</title><style>img{display:block;margin:8px;width:200px;height:120px;object-fit:cover}.bg{width:300px;height:150px;background:url(${A('img/photo.jpg')}) center/cover}</style></head><body>
<img id="png" src="${A('img/photo.png')}"><img id="jpg" src="${A('img/photo.jpg')}"><img id="webp" src="${A('img/photo.webp')}">
<img id="svg" src="${A('img/logo.svg')}"><img id="gif" src="${A('img/pixel.gif')}"><img id="bmp" src="${A('img/bitmap.bmp')}">
<img id="huge" src="${A('img/huge.png')}"><img id="mislabeled" src="${A('img/photo-mislabeled.png')}">
<img id="nocors" src="${A('img/photo.jpg', false)}"><img id="404" src="${A('img/missing.png')}">
<img id="datauri" src="data:image/gif;base64,R0lGODlhAQABAIAAAP8AAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==">
<picture><source srcset="${A('img/photo.webp')}" type="image/webp"><img id="picture" src="${A('img/photo.jpg')}"></picture>
<img id="srcset" src="${A('img/photo.png')}" srcset="${A('img/photo.png')} 1x, ${A('img/photo.jpg')} 2x">
<div class="bg" id="bg"></div></body></html>`;

  pages.gradients = `<!DOCTYPE html><html><head><title>Gradientes</title><style>div{width:200px;height:80px;margin:6px;background-color:#ffeb3b}
#over{background-image:linear-gradient(90deg,red -20%,blue 120%)}
#twopos{background-image:linear-gradient(90deg,red 10% 30%,blue 30% 100%)}
#px{background-image:linear-gradient(90deg,red 20px,blue 150px)}
#radial{background-image:radial-gradient(circle at 30% 40%,#fff,#000 150%)}
#conic{background-image:conic-gradient(from 45deg,red,yellow,lime,aqua,blue,magenta,red)}
#multi{background:linear-gradient(rgba(0,0,0,.5),rgba(0,0,0,.5)),url(${A('img/photo.jpg')}) center/cover}
#textgrad{background:linear-gradient(90deg,#f0f,#0ff);-webkit-background-clip:text;background-clip:text;color:transparent;font-size:32px;font-weight:800}
#calc{background-image:linear-gradient(to right,red calc(50% - 10px),blue calc(50% + 10px))}
#oklch{background:oklch(70% 0.25 30)} #p3{background:color(display-p3 1 0 0)} #wide{color:color(display-p3 0 1 0);background:none}
</style></head><body><div id="over"></div><div id="twopos"></div><div id="px"></div><div id="radial"></div><div id="conic"></div><div id="multi"></div><div id="textgrad">Texto gradiente</div><div id="calc"></div><div id="oklch"></div><div id="p3"></div><div id="wide">P3 verde</div></body></html>`;

  pages.text = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Texto e idiomas</title><style>
body{font-family:"Helvetica Neue",Arial,sans-serif;padding:20px} .x{font-family:"Font Que Não Existe",fantasy}
.clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;width:200px}
.ls{letter-spacing:-.05em;line-height:0} .lh{line-height:normal} .sc{font-variant:small-caps} .up{text-transform:uppercase}
.tiny{font-size:.4px} .zero{font-size:0} .w950{font-weight:950} .ob{font-style:oblique 10deg}
</style></head><body>
<p>Português: ação, coração, pão.</p><p dir="rtl" lang="ar">مرحبا بالعالم — العربية</p><p dir="rtl" lang="he">שלום עולם</p>
<p lang="ja">日本語のテキストとカタカナ</p><p lang="ko">한국어 텍스트</p><p lang="zh">中文文本</p><p lang="th">ภาษาไทย</p><p lang="hi">हिन्दी पाठ</p>
<p>Emoji 👩🏽‍💻🚀🇧🇷 e símbolos ✓ → ∞</p><p class="x">Fonte exótica</p><p class="clamp">Texto longo que deve ser cortado em duas linhas com reticências no final porque é muito longo mesmo para caber.</p>
<p class="ls">espaçamento negativo e line-height 0</p><p class="lh">line-height normal</p><p class="sc">Small Caps</p><p class="up">maiúsculas</p>
<p class="tiny">fonte 0.4px</p><p class="zero">fonte zero</p><p class="w950">peso 950</p><p class="ob">oblíquo</p>
<p>Links: <a href="/relativo">relativo</a>, <a href="javascript:void(0)">js</a>, <a href="mailto:a@b.com">mail</a>, <a href="#topo">âncora</a></p>
<p>Separadores linha nbsp​zero-width﻿bom</p>
<pre>  código   com    espaços
	e tab</pre><p>${'Texto muito longo. '.repeat(3000)}</p></body></html>`;

  pages.malformed = `<html><head><title>Malformado</title><body><div><p>Parágrafo sem fechar<div>div dentro de p<span>span <b>negrito <i>misturado</b> itálico</i></span></div>
</div></div></div><table><tr><td>célula<td>outra<tr><td colspan=2>linha 2</table><ul><li>um<li>dois</ul><img src=nada.png><script>document.write('<p>escrito por script</p>')</script>
<p>&nbsp;&amp;&lt;&gt;&copy;&#x1F600;&unknown;</p><svg width=30 height=30><circle cx=15 cy=15 r=10 fill=red></svg>`;

  pages.svg = `<!DOCTYPE html><html><head><title>SVG</title></head><body>
<svg style="display:none"><symbol id="heart" viewBox="0 0 24 24"><path d="M12 21l-9-9a5 5 0 017-7l2 2 2-2a5 5 0 017 7z"/></symbol></svg>
<svg id="inline-use" width="32" height="32" fill="red"><use href="#heart"></use></svg>
<svg id="xlink-use" width="32" height="32" fill="blue"><use xlink:href="#heart"></use></svg>
<svg id="external-use" width="32" height="32"><use href="${A('img/sprite.svg')}#star"></use></svg>
<svg id="current" width="32" height="32" style="color:#4caf50"><rect width="32" height="32" fill="currentColor"/></svg>
<svg id="text" width="120" height="30"><text x="0" y="20" font-family="Inter">SVG&nbsp;text</text></svg>
<svg id="foreign" width="100" height="40"><foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">HTML</div></foreignObject></svg>
<svg id="pct" width="100%" height="50" viewBox="0 0 100 10" preserveAspectRatio="none"><rect width="100" height="10" fill="orange"/></svg>
<svg id="filter" width="60" height="60"><defs><filter id="b"><feGaussianBlur stdDeviation="3"/></filter><linearGradient id="g"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs><rect width="60" height="60" fill="url(#g)" filter="url(#b)"/></svg>
<svg id="zero" width="0" height="0"></svg><svg id="huge" width="20000" height="20000" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>
</body></html>`;

  pages.layout = `<!DOCTYPE html><html><head><title>Layout</title><style>body{margin:0;font-family:Inter}
nav{position:sticky;top:0;background:#111;color:#fff;padding:12px;z-index:10;display:flex;gap:12px}
.fab{position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:50%;background:#e91e63}
.row{display:flex;gap:10px;padding:10px;flex-wrap:wrap} .row>div{background:#eee;padding:8px;min-width:80px}
.g1{flex-grow:.5}.g2{flex-grow:1.5}.g3{flex:2}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:10px}.grid>div{background:#cfd8dc;height:40px}.span{grid-row:span 2}
.scroll{height:120px;overflow-y:auto;border:1px solid #ccc}.scroll div{height:400px;background:linear-gradient(#fff,#aaa)}
.neg{margin-top:-20px;transform:rotate(-8deg) scale(1.2);background:#ffc107;width:120px;height:40px}
.pseudo::before{content:"";display:block;width:20px;height:20px;background:#673ab7}.pseudo::after{content:"→ depois";color:#673ab7}
.blur{filter:blur(2px);backdrop-filter:blur(8px);mix-blend-mode:multiply;background:rgba(0,150,136,.5);width:100px;height:40px}
.hidden{display:none}.invisible{visibility:hidden;height:20px}.zerobox{width:0;height:0;padding:0}
.outline{outline:3px dashed #f44336;outline-offset:4px;width:80px;height:30px}.borders{border-top:4px solid red;border-left:1px solid blue;width:80px;height:30px}
.shadow{box-shadow:0 0 0 4px #000,inset 0 2px 4px rgba(0,0,0,.4),0 10px 30px -5px rgba(0,0,0,.3);width:80px;height:40px;margin:20px}
.tshadow{text-shadow:2px 2px 0 #f00}.radius{border-radius:50% 10% / 20% 40%;width:80px;height:40px;background:#03a9f4}
table{border-collapse:collapse}td,th{border:1px solid #999;padding:4px}
</style></head><body><nav><a href="#s1" style="color:#fff">Seção 1</a><a href="#s2" style="color:#fff">Seção 2</a></nav>
<div class="row"><div class="g1">grow .5</div><div class="g2">grow 1.5</div><div class="g3">flex 2</div><div>fixo</div><div>quebra</div><div>quebra 2</div></div>
<div class="grid"><div class="span">span</div><div>b</div><div>c</div><div>d</div><div>e</div></div>
<section id="s1" class="scroll"><div>conteúdo rolável</div></section><div class="neg">negativo</div><div class="pseudo">pseudo</div>
<div class="blur">blur</div><div class="hidden">oculto</div><div class="invisible">invisível</div><div class="zerobox"></div>
<div class="outline"></div><div class="borders"></div><div class="shadow"></div><p class="tshadow">sombra de texto</p><div class="radius"></div>
<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td rowspan="2">1</td><td>2</td></tr><tr><td>3</td></tr></tbody></table>
<form><input placeholder="Nome"><input type="checkbox" checked><select><option>Opção</option></select><textarea>texto</textarea><button>Enviar</button><input type="range"></form>
<canvas id="cv" width="100" height="50"></canvas><script>const c=document.getElementById('cv').getContext('2d');c.fillStyle='#ff9800';c.fillRect(0,0,100,50);</script>
<video width="160" height="90" poster="${A('img/photo.jpg')}"></video><iframe src="${A('basic.html')}" width="200" height="100"></iframe>
<iframe src="https://www.youtube.com/embed/xyz" width="200" height="100"></iframe>
<section id="s2" style="height:300px;background:#e8f5e9">Seção 2</section><div class="fab"></div></body></html>`;

  pages.tokens = `<!DOCTYPE html><html><head><title>Tokens</title><style>
:root{--brand\\.primary:#ff0000;--color-:#00ff00;--\\$money:#0000ff;--ok-name:#123456;--a\\/\\/b:#abcdef;--spacing-1\\.5:#fedcba;--dup:#111111;--Dup:#222222;--emoji-✓:#333333}
@media (prefers-color-scheme: dark){:root{--ok-name:#654321}}
div{width:60px;height:30px;margin:4px}</style></head><body>
<div style="background:var(--brand\\.primary)"></div><div style="background:var(--color-)"></div><div style="background:var(--\\$money)"></div>
<div style="background:var(--ok-name)"></div><div style="background:var(--ok-name)"></div><div style="background:var(--a\\/\\/b)"></div>
<div style="background:var(--spacing-1\\.5)"></div><div style="background:var(--dup)"></div><div style="background:var(--Dup)"></div><div style="background:var(--emoji-✓)"></div>
<div style="background:#777"></div><div style="background:#777"></div></body></html>`;

  // ~4000 elements, apple.com-like structure.
  let heavy = `<!DOCTYPE html><html><head><title>Página pesada</title><style>body{margin:0;font-family:"SF Pro Display","Helvetica Neue",Helvetica,Arial,sans-serif}
.gn{position:sticky;top:0;height:44px;background:rgba(22,22,23,.8);backdrop-filter:saturate(180%) blur(20px);display:flex;justify-content:center;gap:30px;align-items:center;z-index:9}
.gn a{color:#e8e8ed;font-size:12px;text-decoration:none}.tile{height:580px;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding-top:50px;background:#f5f5f7;margin-bottom:12px;position:relative;overflow:hidden}
.tile h2{font-size:56px;font-weight:600;letter-spacing:-.005em;margin:0}.tile p{font-size:28px;margin:6px 0}.ctas{display:flex;gap:16px}.ctas a{padding:11px 21px;border-radius:980px;background:#0071e3;color:#fff;text-decoration:none}
.ctas a+a{background:transparent;color:#0071e3;border:1px solid #0071e3}.tile img{position:absolute;bottom:0;width:100%;height:340px;object-fit:cover}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:0 12px}.foot{font-size:12px;color:#6e6e73;padding:20px;columns:5}</style></head><body>
<nav class="gn">${Array.from({ length: 12 }, (_, i) => `<a href="/p${i}">Item ${i}</a>`).join('')}</nav>`;
  for (let i = 0; i < 24; i++) {
    heavy += `<section class="tile"><h2>Produto ${i}</h2><p>Slogan do produto número ${i}.</p><div class="ctas"><a href="/learn/${i}">Saiba mais</a><a href="/buy/${i}">Comprar</a></div>
<picture><source srcset="${A('img/photo.webp')}" type="image/webp"><img src="${A('img/photo.jpg')}" loading="lazy" alt=""></picture></section>`;
  }
  heavy += '<div class="grid">' + Array.from({ length: 40 }, (_, i) => `<div class="tile" style="height:400px"><h2 style="font-size:40px">Card ${i}</h2><p>${'detalhe '.repeat(5)}</p></div>`).join('') + '</div>';
  heavy += '<footer class="foot">' + Array.from({ length: 600 }, (_, i) => `<a href="/f${i}" style="display:block;color:inherit">Link de rodapé ${i}</a>`).join('') + '</footer></body></html>';
  pages.heavy = heavy;

  pages.spa = `<!DOCTYPE html><html><head><title>SPA</title></head><body><div id="root"></div>
<script>setTimeout(()=>{document.getElementById('root').innerHTML='<h1 id=late>Renderizado por JS</h1><ul>'+Array.from({length:20},(_, i)=>'<li>Item '+i+'</li>').join('')+'</ul>';},600);
fetch('${A('data.json')}').then(r=>r.json()).then(d=>{const p=document.createElement('p');p.id='fetched';p.textContent=d.msg;document.body.appendChild(p);});</script></body></html>`;
  w('data.json', JSON.stringify({ msg: 'dados via fetch' }));

  pages.fonts = `<!DOCTYPE html><html><head><title>Fontes</title><link rel="stylesheet" href="${A('css/site.css', false)}"><style>
@font-face{font-family:"Marca";src:url(${A('fonts/marca.woff2')}) format("woff2")}
@font-face{font-family:"Marca Sem CORS";src:url(${A('fonts/marca.woff2', false)}) format("woff2")}
.a{font-family:"Marca",Georgia,serif}.b{font-family:"Marca Sem CORS",monospace}.c{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-weight:500}
.d{font-family:"Open Sans";font-weight:600}.e{font-family:"Lato";font-weight:500;font-style:italic}.f{font-family:"Inter var",Inter;font-variation-settings:"wght" 640}</style></head><body>
<p class="a">Fonte da marca</p><p class="b">Sem CORS</p><p class="c">Pilha do sistema</p><p class="d">Open Sans 600 (Figma tem SemiBold)</p><p class="e">Lato 500 itálico</p><p class="f">Inter variável</p><p class="ext">CSS externo sem CORS</p></body></html>`;

  pages.hover = `<!DOCTYPE html><html><head><title>Hover</title><style>.b{display:inline-block;padding:10px 16px;background:#333;color:#fff;border-radius:6px;transition:background .2s ease-out}.b:hover{background:#e91e63}
.card{width:200px;padding:12px;border:1px solid #ddd;margin:8px}.card:hover{box-shadow:0 8px 20px rgba(0,0,0,.2);transform:translateY(-2px)}</style></head><body>
<a class="b" href="https://exemplo.com/x">Botão 1</a> <a class="b" href="https://exemplo.com/y">Botão 2</a>
<div class="card"><h3>Card</h3><a class="b" href="#">Dentro</a></div><div class="card"><h3>Card</h3><a class="b" href="#">Dentro</a></div></body></html>`;

  pages.forms = `<!DOCTYPE html><html><head><title>Formulários</title><style>body{font:14px sans-serif;accent-color:#e91e63}
input,select{display:block;margin:6px;width:200px}input[type=checkbox],input[type=radio]{width:16px;height:16px}
.f{padding:6px;border:1px solid #999;color:#111}.f::placeholder{color:rgb(0,128,0);font-style:italic}.f:focus{border-color:#0057ff;outline:2px solid #0057ff}.f:disabled{background:#eee;color:#999}</style></head><body>
<select><option>Primeira</option><option selected>Segunda opção</option></select>
<input type="checkbox" checked><input type="checkbox"><input type="radio" checked><input type="range" min="0" max="10" value="7">
<input type="date" value="2026-01-02"><input type="color" value="#ff8800"><input type="file">
<input class="f" placeholder="Seu e-mail"></body></html>`;
  pages.deep = `<!DOCTYPE html><html><head><title>Profundo</title></head><body>${'<div style="padding:1px">'.repeat(400)}fundo${'</div>'.repeat(400)}</body></html>`;
  pages.empty = `<!DOCTYPE html><html><head><title>Vazia</title></head><body></body></html>`;
  pages.darkmode = `<!DOCTYPE html><html><head><title>Tema</title><style>:root{--bg:#ffffff;--fg:#111111;color-scheme:light dark}
@media (prefers-color-scheme: dark){:root{--bg:#121212;--fg:#eeeeee}}body{background:var(--bg);color:var(--fg)}div{background:var(--fg);width:50px;height:20px}</style></head><body><p>Texto</p><div></div><div></div></body></html>`;
  // Geometria do auto layout: margens, flex-basis/shrink, aspect-ratio, inline-block e tabela.
  pages.autolayout = `<!DOCTYPE html><html><head><title>Auto layout</title><style>body{margin:0;font-family:Inter;font-size:14px}
.c{display:flex;flex-direction:column;width:400px;padding:10px;background:#eee;margin-bottom:20px}.c>div{height:30px;background:#f44}
.r{display:flex;width:600px;height:50px;background:#ddd;margin-bottom:20px}.r>div{background:#2196f3}
</style></head><body>
<div id="col" class="c"><div id="c1" style="margin-top:12px"></div><div id="c2" style="margin:20px 40px 0 16px"></div><div id="c3" style="width:200px;margin:8px auto"></div><div id="c4" style="margin-bottom:6px"></div></div>
<div id="uni" class="c"><div id="u1" style="margin-bottom:10px"></div><div id="u2" style="margin-bottom:10px"></div><div id="u3"></div></div>
<div id="row" class="r"><div id="r1" style="width:60px;margin-right:10px"></div><div id="r2" style="width:60px;margin-top:8px"></div><div id="r3" style="width:60px;margin-left:auto"></div></div>
<div id="basis" class="r"><div id="b1" style="flex:1 1 auto"><div style="width:120px;height:10px;background:#000"></div></div><div id="b2" style="flex:1 1 auto"><div style="width:20px;height:10px;background:#000"></div></div><div id="b3" style="flex:0 0 150px"></div><div id="b4" style="flex:0 1 400px"></div></div>
<div id="ar" style="width:200px;aspect-ratio:16/9;background:#09f;margin-bottom:20px"></div>
<div id="inl" style="width:500px;margin-bottom:20px">Texto <span style="display:inline-block;width:40px;height:20px;background:#e91e63"></span> no meio <span style="display:inline-flex;width:60px;height:24px;background:#4caf50"></span> fim</div>
<div id="inl2" style="width:500px;margin-bottom:20px"><span id="i1" style="display:inline-block;width:40px;height:20px;background:#e91e63"></span> <span id="i2" style="display:inline-flex;width:60px;height:34px;background:#4caf50"></span> <span id="i3" style="display:inline-block;width:30px;height:10px;margin-left:12px;background:#000"></span></div>
<table id="tb" style="border-collapse:collapse"><tr><td id="t1" style="border:1px solid #999;padding:6px">A</td><td id="t2" style="border:1px solid #999;padding:6px">coluna larga</td></tr><tr><td id="t3" style="border:1px solid #999;padding:6px;height:40px">texto maior</td><td id="t4" style="border:1px solid #999;padding:6px">x</td></tr></table>
</body></html>`;
  pages.anchors = `<!DOCTYPE html><html><head><title>Âncoras</title></head><body><a href="#fim">Ir ao fim</a><a href="${base}/cors/basic.html">Outra página</a><div style="height:1500px"></div><h2 id="fim">Fim</h2></body></html>`;

  pages.grid = `<!DOCTYPE html><html><head><title>Grid</title><style>.g{display:grid;grid-template-columns:repeat(3,1fr);gap:16px 24px;width:600px;padding:10px}.g>div{background:#cde;height:60px}.wide{grid-column:span 2}</style></head><body><div class="g" id="grade"><div>A</div><div class="wide">B largo</div><div>C</div><div>D</div><div>E</div></div></body></html>`;
  // Repeated cards (ids, numbered classes, widths differing by a few px) and
  // buttons that only differ by BEM modifier → components + a variant set.
  const ico = '<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="currentColor"/></svg>';
  pages.components = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Componentes</title><style>
body{margin:0;font-family:Inter,sans-serif}.grid{display:flex;gap:16px;padding:24px}
.card{padding:16px;border-radius:12px;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.1);display:flex;flex-direction:column;gap:8px}
.btn{display:inline-flex;gap:6px;align-items:center;padding:8px 14px;border-radius:8px;color:#fff;text-decoration:none}
.btn--primary{background:#0d99ff}.btn--ghost{background:#eee;color:#333}.bar{display:flex;gap:8px;padding:24px}</style></head><body>
<div class="grid">${[['Plano Básico', 241], ['Plano Pro', 243], ['Plano Equipe', 240]].map(([t, w], i) => `<div class="card card-${i + 1}" id="plan-${i + 7}" style="width:${w}px"><h3>${t}</h3><p>Descrição ${i + 1}</p></div>`).join('')}</div>
<div class="bar"><a class="btn btn--primary" href="#a">${ico}<span>Assinar</span></a><a class="btn btn--primary" href="#b">${ico}<span>Comprar</span></a><a class="btn btn--ghost" href="#c">${ico}<span>Saiba mais</span></a></div></body></html>`;
  pages.media = `<!DOCTYPE html><html><head><title>Mídia</title><style>body{margin:0;padding:10px}
@font-face{font-family:"Font Awesome 6 Free";src:url(${A('fonts/missing.woff2')})}
.fa::before{font-family:"Font Awesome 6 Free";content:"\\f015";font-size:24px}
.mi{font-family:"Material Icons";font-size:24px;display:inline-block;width:24px;height:24px;overflow:hidden}
#objpos{width:100px;height:100px;object-fit:cover;object-position:0% 0%}
#bgpos{width:100px;height:100px;background:url(${A('img/photo.jpg')}) right top/cover no-repeat}
#conic{width:100px;height:100px;background:conic-gradient(from 90deg at 30% 40%,red,blue,red)}
#avatar{width:80px;height:80px;clip-path:circle(50%)}</style></head><body>
<img id="svgimg" src="${A('img/logo.svg')}" width="120" height="40">
<img id="svgdata" src="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="red"/></svg>')}" width="40" height="40">
<i class="fa" id="fa"></i><span class="mi" id="mi">home</span>
<img id="objpos" src="${A('img/photo.png')}"><div id="bgpos"></div><div id="conic"></div><img id="avatar" src="${A('img/photo.jpg')}"></body></html>`;

  for (const [k, v] of Object.entries(pages)) w(k + '.html', v);

  // zip: index.html + relative css + image
  w('bundle.zip', zip([
    ['site/index.html', `<!DOCTYPE html><html><head><title>Do ZIP</title><link rel="stylesheet" href="estilo.css"></head><body><h1 class="t">Página do zip</h1><img src="img/foto.png" width="160" height="90"><div class="bg"></div></body></html>`],
    ['site/estilo.css', '.t{color:#2e7d32;font-family:Roboto}.bg{width:160px;height:90px;background:url(img/foto.jpg) center/cover}'],
    ['site/img/foto.png', png.buf], ['site/img/foto.jpg', jpg.buf],
    ['site/outra.html', '<html><body><p>segunda página</p></body></html>'],
  ]));

  // mhtml via Chromium (what "Salvar como página completa" produces)
  {
    const p2 = await browser.newPage();
    await p2.goto(base + '/cors/basic.html');
    const cdp = await p2.context().newCDPSession(p2);
    const { data } = await cdp.send('Page.captureSnapshot', { format: 'mhtml' });
    w('saved.mhtml', data);
    await p2.close();
  }

  // eml: multipart/related with a cid: image, quoted-printable HTML
  {
    const html = '<html><body><h1 style=3D"color:#c62828">Newsletter =E2=9C=93</h1><p>Ol=C3=A1, Jo=C3=A3o!</p><img src=3D"cid:logo123" width=3D"120" height=3D"40"></body></html>';
    const eml = [
      'From: "Loja" <loja@exemplo.com>', 'To: cliente@exemplo.com', 'Subject: =?UTF-8?B?' + Buffer.from('Promoção de verão ☀️').toString('base64') + '?=',
      'Date: Tue, 1 Dec 2026 10:00:00 -0300', 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="REL"', '',
      '--REL', 'Content-Type: multipart/alternative; boundary="ALT"', '',
      '--ALT', 'Content-Type: text/plain; charset=utf-8', '', 'Versão texto', '',
      '--ALT', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', html, '', '--ALT--', '',
      '--REL', 'Content-Type: image/png', 'Content-Transfer-Encoding: base64', 'Content-ID: <logo123>', '', png.buf.toString('base64').replace(/.{76}/g, '$&\r\n'), '', '--REL--', '',
    ].join('\r\n');
    w('newsletter.eml', eml);
  }

  // PDF (2 pages) via Chromium print
  {
    const p3 = await browser.newPage();
    await p3.setContent(`<style>@page{size:600px 800px;margin:0}body{margin:0;font-family:Arial}.pg{width:600px;height:800px;position:relative;page-break-after:always}h1{position:absolute;left:40px;top:40px;margin:0;color:#c0392b}</style>
<div class="pg"><h1>Relatório</h1><p style="position:absolute;top:120px;left:40px">Receita cresceu 12%.</p></div><div class="pg"><h1>Página 2</h1></div>`);
    w('report.pdf', await p3.pdf({ width: '600px', height: '800px', printBackground: true, preferCSSPageSize: true }));
    await p3.close();
  }

  // Extension capture bundle (easyhtml-capture v1)
  w('capture.easyhtml.json', JSON.stringify({
    format: 'easyhtml-capture', version: 1, createdAt: new Date().toISOString(), source: 'extension', kind: 'page',
    pages: [{ id: 'c1', capturedAt: new Date().toISOString(), devicePixelRatio: 2, scroll: { x: 0, y: 0 }, colorScheme: 'light', selection: false,
      url: 'https://app.exemplo.com/painel', title: 'Painel logado', viewport: { width: 1280, height: 800 },
      html: `<!DOCTYPE html><html data-easyhtml-capture="1"><head><base href="https://app.exemplo.com/"><title>Painel logado</title><style data-easyhtml-css>.k{padding:20px;background:#fafafa}</style></head><body><div class="k"><h1>Olá, usuário</h1><img src="${png.buf ? 'data:image/png;base64,' + png.buf.toString('base64') : ''}" width="64" height="36"></div></body></html>` }],
  }));

  await page.close();
  return { pages: Object.keys(pages) };
}

module.exports = { makeFixtures, zip };
