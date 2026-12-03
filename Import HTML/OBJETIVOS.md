# Objetivos do easyHTML: paridade com o html.to.design

Este arquivo tem duas partes:

- **Parte A** lista todas as funções que o html.to.design oferece, segundo a documentação pública dele (lida em 02/12/2026), e transforma cada uma em objetivo do easyHTML.
- **Parte B** detalha a fidelidade de conversão: cada recurso de HTML/CSS e o equivalente no Figma. É o que decide se o resultado "parece igual" ao site.

O status reflete o código da branch `claude/project-thread-qlqj1u` (PR #1). Nenhum item foi testado ponta a ponta no Figma Desktop ainda, então ✅ significa "implementado no código".

Legenda: ✅ feito · 🟡 parcial · ⬜ a fazer · ➖ fora de escopo (negócio ou produto separado)
Prioridade: **P1** essencial para paridade · **P2** importante · **P3** diferencial ou avançado

Fontes: [Features](https://html.to.design/docs/free-features/) · [PRO](https://html.to.design/docs/pro-plan/) · [Extensão](https://html.to.design/docs/what-is-the-browser-extension/) · [Aba Extension](https://html.to.design/docs/extension-tab/) · [Aba File](https://html.to.design/docs/file-tab/) · [Aba Code](https://html.to.design/docs/code-tab/) · [Scrap assets](https://html.to.design/docs/scrap-websites-for-missing-design-assets/) · [Redesign](https://html.to.design/docs/redesign-websites/)

---

# Parte A. Funções do html.to.design

## A1. De onde importar

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A1.1 | Aba Web: importar qualquer URL pública | Importar por URL | 🟡 funciona via proxy que o João precisa publicar | P1 |
| A1.2 | Aba Code (Editor): colar HTML e CSS opcional e clicar Create | Colar HTML | ✅ (CSS separado: ⬜) | P1 |
| A1.3 | Editor Update: selecionar uma seção importada, editar o código e atualizar o design | Reabrir o HTML de uma camada, editar e reimportar no lugar | ⬜ | P2 |
| A1.4 | Aba File: `.html` / `.htm` | Importar arquivo | ✅ | P1 |
| A1.5 | Aba File: `.zip` de site (HTML, CSS, imagens, JS), todas as páginas | Ler zip e resolver arquivos relativos | ⬜ | P1 |
| A1.6 | Aba File: `.zip` do Google Stitch | Caso particular do A1.5 | ⬜ | P2 |
| A1.7 | Aba File: `.mhtml` / `.mht` (página salva em um arquivo) | Ler MHTML | ⬜ | P2 |
| A1.8 | Aba File: e-mails `.eml`, `.emlx`, `.msg` | Extrair o HTML do e-mail | ⬜ | P3 |
| A1.9 | Arrastar arquivos, vários arquivos ou uma pasta; soltar direto no canvas | Drag and drop múltiplo | 🟡 um arquivo por vez | P2 |
| A1.10 | Importar vários arquivos de uma vez (PRO) | Importação em lote de arquivos | ⬜ | P2 |
| A1.11 | Bulk de URLs: colar uma lista e importar tudo (PRO) | Importação em lote de URLs | ⬜ | P2 |
| A1.12 | Quick actions do Figma: digitar o nome do plugin e colar a URL | Parâmetros do plugin em quick actions | ⬜ | P3 |
| A1.13 | MCP: Claude, Cursor, Codex e outros agentes importam URL e HTML no canvas | Servidor MCP próprio ou compatibilidade com o Figma MCP | ⬜ | P3 |
| A1.14 | PDFs (online, embutidos ou locais) viram texto, vetor e imagem | Fora do foco HTML | ➖ | — |

## A2. Extensão de navegador

A extensão resolve o que o servidor não alcança: páginas com login, localhost, staging, bot protection e prévias de ferramentas de IA. É um produto separado do plugin, mas é a parte que mais diferencia o html.to.design.

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A2.1 | Extensão para Chrome e Chromium (Edge, Brave, Arc, Opera) | Extensão própria que captura o DOM já renderizado | ⬜ | P2 |
| A2.2 | Capturar página inteira (todos os viewports e temas marcados) | Captura de página | ⬜ | P2 |
| A2.3 | Capturar seleção: um ou vários elementos (atalhos para pai, filhos, Shift para vários) | Captura de elementos | ⬜ | P2 |
| A2.4 | Gravar fluxo: um frame por passo de navegação | Record flow | ⬜ | P3 |
| A2.5 | Rolar a página para carregar imagens lazy, com botão para pular | Auto-scroll antes de capturar | ⬜ | P2 |
| A2.6 | Arquivo `.h2d` local com tudo que a captura precisa | Formato próprio de captura (ex.: `.ehtml` em JSON) | ⬜ | P2 |
| A2.7 | Enviar captura para a aba Extension do plugin (lista, importar uma ou várias, auto-import) | Fila de capturas no plugin | ⬜ | P3 |
| A2.8 | Copiar para a área de transferência e colar no Figma sem plugin | Colar no canvas | ⬜ | P3 |
| A2.9 | Copiar texto rico selecionado como uma camada de texto | Copy rich text | ⬜ | P3 |
| A2.10 | Capturar prévias de IA (v0, Lovable, Bolt, Claude, Figma Make, Gemini, ChatGPT) | Detectar o iframe da prévia e capturar só ele | ⬜ | P2 |
| A2.11 | Capturar Notion, Canva, Google Slides, Pitch, Gmail (só o documento) | Capturas específicas por ferramenta | ⬜ | P3 |
| A2.12 | Screenshot de página inteira em PNG por viewport e tema | Screenshot | ⬜ | P3 |
| A2.13 | Capturar como Code Layer (HTML vivo dentro do Figma) | Code Layer | ⬜ | P3 |
| A2.14 | Exportar como arquivo do Figma Make | Exportar `.make` | ➖ | — |

## A3. Opções de importação

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A3.1 | Vários viewports em uma importação (1920, 1440, 1024, 768, 390, editáveis) | Multi-viewport | ✅ (larguras editáveis: ⬜) | P1 |
| A3.2 | Temas claro e escuro na mesma importação | Importar em Light e Dark | ⬜ | P1 |
| A3.3 | Vários idiomas em uma importação | Importar versões por idioma | ⬜ | P3 |
| A3.4 | Auto layout opcional | Modo Auto Layout vs. posição absoluta | ✅ | P1 |
| A3.5 | Adicionar hyperlinks | Links do site viram hyperlinks no Figma | ✅ | P1 |
| A3.6 | Nomear camadas pelo elemento HTML | Opção de nomes HTML | ✅ | P1 |
| A3.7 | Criar text styles, color styles e variáveis locais | Gerar estilos e variáveis | ✅ (color styles e variáveis numéricas: ⬜) | P1 |
| A3.8 | Usar estilos locais já existentes no arquivo | Reaproveitar estilos e variáveis do arquivo | 🟡 | P2 |
| A3.9 | Configurações em grupos (Options, Components, Enhancements) com padrão e lista por domínio | Presets por domínio | 🟡 configurações salvas, sem preset por domínio | P2 |
| A3.10 | Lembrar mapeamento de fontes e opções por site | Memória por domínio | ⬜ | P2 |
| A3.11 | Substituir fontes ausentes automaticamente ou escolher manualmente | Mapeamento de fontes | 🟡 fallback fixo, sem escolha | P1 |
| A3.12 | Alerta de fonte ausente com link para baixar | Aviso de fontes | ⬜ | P1 |
| A3.13 | Pular a tela de opções ("Don't show this again") | Lembrar a escolha | ⬜ | P3 |

## A4. Qualidade da conversão

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A4.1 | Auto layout avançado | Flex e grid fiéis (ver Parte B, seção 2) | 🟡 | P1 |
| A4.2 | Gradientes complexos | Linear, radial, cônico e várias camadas | 🟡 cônico parcial | P2 |
| A4.3 | Espaços de cor modernos: Display-P3, `oklch()`, `oklab()` | Converter para sRGB/P3 sem perder a cor | ⬜ | P2 |
| A4.4 | Hover vira componente com variantes | Variante Hover a partir de `:hover` | ⬜ | P1 |
| A4.5 | Transição CSS no hover vira Smart Animate com duração e easing | Interação no protótipo | ⬜ | P3 |
| A4.6 | Importar animações CSS | Animações como protótipo | ⬜ | P3 |
| A4.7 | Imagens em alta resolução quando existem (PRO) | Escolher a maior fonte do `srcset` | 🟡 usa `currentSrc` | P2 |
| A4.8 | Extrair assets: fontes, imagens, cores da marca, estilos de texto e conteúdo | Painel de assets extraídos | ⬜ | P3 |

## A5. Protótipo

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A5.1 | Links automáticos: importar as páginas linkadas e montar o fluxo como protótipo | Seguir links e criar conexões | ⬜ | P3 |
| A5.2 | Âncoras da mesma página rolam até o alvo | Scroll to | ⬜ | P3 |
| A5.3 | Overflow com rolagem no protótipo, sem cortar conteúdo | Overflow scroll | ⬜ | P2 |
| A5.4 | Elementos fixed e sticky no protótipo | Fixed / sticky ao rolar | ⬜ | P2 |

## A6. Depois de importar

| # | Função no html.to.design | Objetivo no easyHTML | Status | Prioridade |
|---|---|---|---|---|
| A6.1 | Enhance: selecionar uma página importada e melhorar imagens e fontes (PRO) | Reprocessar uma importação | ⬜ | P3 |
| A6.2 | Reimportar a mesma página em um clique (PRO) | Guardar a origem na camada e reimportar | ⬜ | P2 |

## A7. Produto e negócio

| # | Função no html.to.design | Status |
|---|---|---|
| A7.1 | Plano grátis (10 importações) e PRO (US$ 12 a 18 por usuário/mês, 1.000 importações por 30 dias) | ➖ não se aplica a um plugin próprio |
| A7.2 | Licenças para times | ➖ |
| A7.3 | Suporte no Discord | ➖ |
| A7.4 | Extrair design system e "Copy to LLM" | ➖ anunciados como "em breve", ainda não existem lá |

## Próximos objetivos para chegar à paridade

1. Fontes: mapeamento com escolha, aviso de fontes ausentes e memória por site (A3.10 a A3.12)
2. Tema claro e escuro na mesma importação, como modos de variável (A3.2)
3. Variantes de hover (A4.4)
4. `.zip` e `.mhtml` na aba de arquivo (A1.5, A1.7)
5. Importação em lote de arquivos e URLs (A1.10, A1.11)
6. Reimportar e editar o código de uma seção já importada (A6.2, A1.3)
7. Extensão de navegador, começando por captura de página e de seleção (A2.1 a A2.3)

---

# Parte B. Fidelidade de conversão (HTML/CSS → Figma)

## 1. Entrada (de onde o HTML vem)

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 1.1 | Colar HTML | Importar HTML colado | ✅ | P1 |
| 1.2 | Arquivo `.html` local | Importar arquivo escolhido | ✅ | P1 |
| 1.3 | URL pública | Importar por link (via proxy) | 🟡 depende do proxy publicado | P1 |
| 1.4 | `<link rel="stylesheet">` externo | Aplicar CSS externo antes de ler estilos | ✅ | P1 |
| 1.5 | `@import` dentro de CSS | Resolver imports encadeados | ⬜ | P2 |
| 1.6 | Arquivos relativos (imagens, fontes, CSS) de um `.zip` ou pasta | Resolver caminhos relativos | ⬜ | P2 |
| 1.7 | JavaScript da página (SPA, conteúdo renderizado por JS) | Capturar o DOM depois do JS rodar | ⬜ | P2 |
| 1.8 | Vários HTMLs de uma vez | Importar várias telas lado a lado | ⬜ | P3 |

## 2. Estrutura e layout

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 2.1 | `display: block` / fluxo normal | Frame com auto layout vertical | ✅ | P1 |
| 2.2 | `display: flex` (direção, wrap) | Auto layout horizontal/vertical, wrap | ✅ | P1 |
| 2.3 | `justify-content`, `align-items`, `align-self` | Alinhamento do auto layout | ✅ | P1 |
| 2.4 | `gap`, `row-gap`, `column-gap` | Spacing e counter-axis spacing | ✅ | P1 |
| 2.5 | `padding` | Padding do frame | ✅ | P1 |
| 2.6 | `margin` (incl. `auto`) | Converter em spacing/padding do pai | ✅ (em flex sem wrap; justify ≠ start só no eixo cruzado) | P1 |
| 2.7 | `flex-grow`, `flex-shrink`, `flex-basis` | Fill / Hug / Fixed | ✅ (FILL só quando reproduz as larguras; senão FIXED medido) | P1 |
| 2.8 | `width/height`, `min-*`, `max-*` | Tamanho fixo e limites min/max | ✅ | P1 |
| 2.9 | `display: grid` | Auto layout em grid do Figma (`layoutMode: GRID`) | 🟡 lê grid, mas não gera grid nativo | P1 |
| 2.10 | `grid-template-*`, `grid-column/row` (span) | Colunas, linhas e span no grid nativo | ⬜ | P2 |
| 2.11 | `position: absolute` | Item absoluto dentro do auto layout | ✅ | P1 |
| 2.12 | `position: fixed` / `sticky` | Fixed ao rolar / sticky no protótipo | 🟡 sem sticky | P2 |
| 2.13 | `z-index` | Ordem das camadas | ✅ | P1 |
| 2.14 | `overflow: hidden` / `scroll` | Clip content / overflow scroll no protótipo | 🟡 sem scroll | P2 |
| 2.15 | `aspect-ratio` | Travar proporção | ✅ (`lockAspectRatio`) | P3 |
| 2.16 | `display: inline` / `inline-block` / `inline-flex` | Itens em linha sem quebrar o auto layout | 🟡 linha única vira auto layout horizontal; várias linhas ficam com x/y | P1 |
| 2.17 | `display: none`, `visibility: hidden`, `content-visibility` | Ignorar ou criar camada oculta | ✅ | P1 |
| 2.18 | `<table>` | Frames em linhas/colunas com larguras corretas | ✅ (larguras e alturas medidas, padding + borda) | P2 |
| 2.19 | `box-sizing` | Medidas corretas de borda e padding | ✅ | P1 |
| 2.20 | Media queries (`@media`) | Um frame por viewport (desktop, tablet, mobile) | ✅ | P1 |
| 2.21 | Container queries (`@container`) | Respeitar o tamanho do container | ⬜ | P3 |
| 2.22 | `direction: rtl` / `writing-mode` | Ordem invertida e texto vertical | ⬜ | P3 |

## 3. Texto e tipografia

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 3.1 | Texto simples | Text node editável | ✅ | P1 |
| 3.2 | `font-family` | Fonte do Figma, com fallback | 🟡 falta mapeamento de fontes | P1 |
| 3.3 | Fontes web (`@font-face`, Google Fonts) | Detectar e avisar fontes ausentes | ⬜ | P1 |
| 3.4 | `font-size`, `font-weight`, `font-style` | Tamanho, peso, itálico | ✅ | P1 |
| 3.5 | `line-height`, `letter-spacing` | Line height e tracking | ✅ | P1 |
| 3.6 | `text-align` | Alinhamento horizontal | ✅ | P1 |
| 3.7 | `vertical-align` | Alinhamento vertical em linha/célula | 🟡 célula (top/middle/bottom); em linha: alinhamento escolhido pela geometria | P3 |
| 3.8 | `text-transform` | Text case (upper, lower, title) | ✅ | P2 |
| 3.9 | `text-decoration` (underline, line-through) | Decoração de texto | ✅ | P2 |
| 3.10 | `text-decoration` estilo, cor e espessura | Decoração com cor/estilo | ⬜ | P3 |
| 3.11 | Texto misto (`<b>`, `<i>`, `<span>`, `<a>` dentro de um parágrafo) | Um text node com estilos por trecho | ✅ | P1 |
| 3.12 | `<a href>` | Hyperlink no texto | ✅ | P1 |
| 3.13 | `text-overflow: ellipsis`, `-webkit-line-clamp` | Truncar texto, max lines | 🟡 | P2 |
| 3.14 | `white-space` (nowrap, pre) | Auto width vs. quebra fixa | ✅ | P1 |
| 3.15 | `<pre>`, `<code>` | Texto monoespaçado preservando espaços | ✅ | P2 |
| 3.16 | `<ul>`, `<ol>`, `list-style` | Lista nativa do Figma (marcadores e numeração) | ⬜ | P2 |
| 3.17 | `::marker` | Marcador personalizado | ⬜ | P3 |
| 3.18 | `text-shadow` | Drop shadow no texto | ⬜ | P2 |
| 3.19 | Texto com gradiente (`background-clip: text`) | Fill de gradiente no texto | 🟡 | P3 |
| 3.20 | `text-indent`, `word-spacing` | Indentação de parágrafo | ⬜ | P3 |
| 3.21 | `font-variant`, `font-feature-settings` (tabular, small caps) | OpenType features | ⬜ | P3 |
| 3.22 | `<sup>`, `<sub>` | Sobrescrito/subscrito | ⬜ | P3 |
| 3.23 | `<br>` | Quebra de linha no texto | ✅ | P1 |

## 4. Cores, fundos e bordas

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 4.1 | `background-color` | Fill sólido | ✅ | P1 |
| 4.2 | `linear-gradient` | Gradient linear | ✅ | P1 |
| 4.3 | `radial-gradient` | Gradient radial | ✅ | P2 |
| 4.4 | `conic-gradient` | Gradient angular | ✅ (GRADIENT_ANGULAR; caixa não quadrada distorce o ângulo) | P3 |
| 4.5 | `repeating-*-gradient` | Gradiente repetido ou imagem | ⬜ | P3 |
| 4.6 | `background-image: url()` | Image fill | ✅ | P1 |
| 4.7 | `background-size` (cover, contain) | Fill / Fit / Tile | ✅ | P1 |
| 4.8 | `background-position` | Recorte da imagem no lugar certo | 🟡 (com `background-size: cover`, valores % ou px de 2 termos → CROP) | P2 |
| 4.9 | Vários fundos empilhados | Vários fills na ordem certa | 🟡 | P2 |
| 4.10 | `opacity` | Opacidade da camada | ✅ | P1 |
| 4.11 | Cores com alpha (rgba, hsla, `color-mix`, `oklch`) | Cor com opacidade correta | 🟡 sem oklch/color-mix testado | P2 |
| 4.12 | `border` (largura, cor) | Stroke | ✅ | P1 |
| 4.13 | Bordas diferentes por lado | Stroke individual por lado | ✅ | P1 |
| 4.14 | `border-style: dashed / dotted` | Stroke tracejado (dash pattern) | ⬜ | P2 |
| 4.15 | `border-radius` (incl. por canto) | Corner radius individual | ✅ | P1 |
| 4.16 | `outline` | Stroke externo | ✅ | P2 |
| 4.17 | `border-image` | Imagem na borda | ⬜ | P3 |

## 5. Efeitos e transformações

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 5.1 | `box-shadow` | Drop shadow | ✅ | P1 |
| 5.2 | `box-shadow: inset` | Inner shadow | ✅ | P2 |
| 5.3 | Várias sombras | Vários efeitos | ✅ | P2 |
| 5.4 | `filter: blur()` | Layer blur | ✅ | P2 |
| 5.5 | `backdrop-filter: blur()` | Background blur (vidro) | ✅ | P2 |
| 5.6 | Outros filtros (brightness, grayscale, drop-shadow) | Ajuste de imagem ou efeito | ⬜ | P3 |
| 5.7 | `mix-blend-mode` | Blend mode da camada | ✅ | P3 |
| 5.8 | `transform: rotate()` | Rotação | 🟡 | P2 |
| 5.9 | `transform: scale / translate / skew / matrix` | Tamanho e posição finais corretos | 🟡 | P2 |
| 5.10 | `clip-path` | Máscara com forma | 🟡 (`circle(50%)`, `ellipse(50% 50%)` e `inset(0 round R)` viram raio; outras formas: ⬜) | P3 |
| 5.11 | `mask-image` | Máscara de imagem/gradiente | ⬜ | P3 |
| 5.12 | `transition`, `animation`, `@keyframes` | Smart animate entre variantes | ⬜ | P3 |

## 6. Mídia e elementos especiais

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 6.1 | `<img>` (incl. `srcset`) | Image fill com a imagem real | ✅ | P1 |
| 6.2 | `object-fit` | Fill / Fit / Crop | ✅ | P1 |
| 6.3 | `object-position` | Recorte posicionado | ✅ (com `object-fit: cover`) | P3 |
| 6.4 | `<svg>` inline | Vetor editável | ✅ | P1 |
| 6.5 | `<svg><use>` / sprites de ícone | Vetor resolvido a partir do símbolo | 🟡 | P2 |
| 6.6 | Imagens `.svg` via `<img>` | Vetor editável, não bitmap | ✅ (`.svg` e `data:image/svg+xml` com object-fit fill/contain; erro de parse → imagem) | P2 |
| 6.7 | `<canvas>` | Snapshot como imagem | ✅ | P3 |
| 6.8 | `<video>` | Frame com o `poster` como imagem | ⬜ | P3 |
| 6.9 | `<iframe>` (YouTube, mapas) | Placeholder com nome e tamanho | 🟡 | P3 |
| 6.10 | `<picture>` / `<source>` | Usar a imagem escolhida pelo navegador | 🟡 | P2 |
| 6.11 | Ícones por fonte (Font Awesome, Material Icons) | Converter em vetor | 🟡 (vira imagem PNG 2x desenhada com a fonte da página, não vetor) | P2 |
| 6.12 | `::before` / `::after` | Camadas extras (ícones, decorações) | ✅ | P1 |

## 7. Formulários e estados

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 7.1 | `<input>` texto, `<textarea>` | Campo com valor ou placeholder | ✅ | P1 |
| 7.2 | `<button>` | Botão como frame com auto layout | ✅ | P1 |
| 7.3 | `<select>` | Campo com opção selecionada e seta | ✅ estilo do CSS + opção selecionada + seta vetorial (sem seta própria com `appearance:none`) | P2 |
| 7.4 | Checkbox, radio, toggle | Desenhar no estado marcado/desmarcado | ✅ nativos desenhados com `accent-color`; toggles (`role=switch`/`appearance:none`) seguem o CSS | P2 |
| 7.5 | `<input type="range/date/file/color">` | Representação visual nativa | 🟡 trilho+thumb, valor (ou máscara dd/mm/aaaa), amostra de cor, botão+nome do arquivo; sem ícone de calendário | P3 |
| 7.6 | `::placeholder` | Cor e estilo do placeholder | ✅ estilo computado de `::placeholder` | P2 |
| 7.7 | `:hover`, `:focus`, `:active` | Variantes do componente (Default, Hover, Focus) | 🟡 Hover e Focus (`:focus`/`:focus-visible`) no mesmo component set; `:active` não | P2 |
| 7.8 | `:disabled`, `[aria-*]` | Variante Disabled | 🟡 `:disabled` vira `State=Disabled`; `[aria-*]` não | P3 |
| 7.9 | `<details>` / `<summary>`, `<dialog>` | Estado aberto e fechado | ⬜ | P3 |

## 8. Design system (tokens, estilos e componentes)

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 8.1 | Variáveis CSS de cor (`--cor`) | Variables de cor ligadas aos fills | ✅ | P1 |
| 8.2 | Variáveis CSS de número (espaço, raio, tamanho) | Variables numéricas ligadas a padding, gap e radius | ⬜ | P1 |
| 8.3 | Variáveis CSS de texto (fonte) | Variables de string | ⬜ | P3 |
| 8.4 | Tema claro/escuro (`prefers-color-scheme`, `[data-theme]`) | Uma coleção com modos Light e Dark | ⬜ | P2 |
| 8.5 | Breakpoints | Modos de variável por viewport | ⬜ | P3 |
| 8.6 | Tipografia repetida | Text styles | ✅ | P1 |
| 8.7 | Sombras repetidas | Effect styles | ✅ | P2 |
| 8.8 | Cores repetidas sem variável CSS | Color variables ou styles gerados | 🟡 | P2 |
| 8.9 | Elementos repetidos (cards, botões) | Componentes e instâncias | ✅ | P1 |
| 8.10 | Mesma classe com modificadores (`.btn--primary`, `.btn--ghost`) | Component set com variantes | ⬜ | P2 |
| 8.11 | Texto e imagem que mudam entre instâncias | Component properties (text, boolean, instance swap) | ⬜ | P2 |
| 8.12 | Uso de variáveis já existentes no arquivo Figma | Reaproveitar em vez de duplicar | 🟡 | P2 |
| 8.13 | Grid de colunas da página (container + colunas) | Layout grid no frame | ⬜ | P3 |

## 9. Organização e semântica das camadas

| # | Função | Objetivo no Figma | Status | Prioridade |
|---|---|---|---|---|
| 9.1 | `id`, `class`, tag | Nome de camada legível | ✅ | P1 |
| 9.2 | Tags semânticas (`header`, `nav`, `main`, `section`, `footer`) | Nome de seção claro | 🟡 | P2 |
| 9.3 | `aria-label`, `alt`, `title` | Nome da camada e descrição | ⬜ | P2 |
| 9.4 | Wrappers sem estilo (`div` dentro de `div`) | Achatar camadas desnecessárias | ✅ | P1 |
| 9.5 | `data-*` próprios (ex.: `data-figma-name`, `data-component`) | Controle manual de nome e componente | ⬜ | P2 |
| 9.6 | Links entre páginas (`<a href="#id">` ou outra tela) | Conexão de protótipo (On click → Navigate) | ⬜ | P3 |
| 9.7 | Âncoras e rolagem | Scroll to no protótipo | ⬜ | P3 |

---

## Próximos passos de fidelidade

Itens P1 e P2 que ainda faltam, na ordem em que mais melhoram o resultado:

1. Grid nativo do Figma para `display: grid` (2.9, 2.10)
2. Mapeamento e aviso de fontes ausentes (3.2, 3.3)
3. Variáveis numéricas para espaço e raio (8.2)
4. Variantes a partir de modificadores e estados `:hover`/`:focus` (8.10, 7.7)
5. Tema claro/escuro como modos de variável (8.4)
6. Listas nativas, bordas tracejadas e text-shadow (3.16, 4.14, 3.18)
7. Select, checkbox e radio (7.3, 7.4)
8. Margens e `flex-basis` mais fiéis (2.6, 2.7)
