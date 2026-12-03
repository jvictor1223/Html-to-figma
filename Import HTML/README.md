# figma-html importer

Plugin do Figma para importar HTML gerado pelo sistema figma-html diretamente como nós editáveis — sem o html.to.figma.

## Como instalar (desenvolvimento local)

1. Abra o Figma Desktop (não funciona no browser)
2. Menu: **Plugins → Development → Import plugin from manifest...**
3. Selecione o arquivo `manifest.json` desta pasta
4. O plugin aparece em: **Plugins → Development → figma-html importer**

## Novidades (paridade com o html.to.design)

| Recurso | Como usar |
|---|---|
| **Importar por link** | Card "Importar por link" → cole a URL → Buscar. Tenta direto; se o site bloquear CORS, usa o proxy configurado em Opções. |
| **CSS externo** | Folhas de estilo `<link>` absolutas são mantidas; em importação por link, as relativas também (é injetado um `<base href>`). |
| **Viewports** | Opções → Desktop 1440 / Tablet 768 / Mobile 375 (multi-seleção). Gera um frame por viewport, com as media queries aplicadas. |
| **Variáveis e estilos** | Opções → "Create variables & styles". Cores viram variáveis na coleção *HTML Import* (com o nome da variável CSS do `:root` quando existir, ex. `--brand-primary` → `brand-primary`); tipografia vira Text Styles; sombras/blur viram Effect Styles. Variáveis e estilos locais com o mesmo valor são reaproveitados, e cores iguais a variáveis de bibliotecas habilitadas no arquivo usam a variável da biblioteca (opção "Usar variáveis das bibliotecas"; tokens semânticos têm preferência). |
| **Componentes** | Opções → "Components for repeated elements". Elementos com a mesma estrutura (cards, itens de lista) viram 1 componente principal + instâncias, com textos e imagens como overrides. |
| **Hyperlinks** | Opções → "Add hyperlinks". Textos dentro de `<a href>` recebem o link no Figma. |
| **Fontes ausentes** | Depois da prévia, aparece "Fontes ausentes no Figma" com uma sugestão para cada fonte que não está instalada; troque se quiser. O plugin percorre toda a pilha `font-family` (ex.: `"Marca", Georgia, serif`), entende `sans-serif`/`serif`/`monospace` e escolhe o peso mais próximo que existe. Textos em japonês, chinês, coreano, árabe, hebraico, tailandês e indianos usam a Noto correspondente. Obs.: plugins não conseguem instalar fontes; fontes que faltam são mapeadas. |
| **Cores modernas** | `oklch()`, `oklab()`, `lab()`, `lch()` e `color(display-p3 …)` são convertidas para sRGB. |
| **Color styles** | Opções → "Also create color styles": cria um Color Style para cada variável de cor (ligado à variável). Color styles locais que já existem são aplicados automaticamente. |
| **Tema** | Opções → Tema: Auto, Claro, Escuro ou Ambos. Força `prefers-color-scheme` e as convenções `.dark` / `data-theme`. Com "Ambos", os tokens ganham um modo **Dark** na coleção (requer plano Figma com mais de 1 modo; no Starter o frame escuro mantém as cores sem variável). |
| **Configuração por site** | Opções e mapeamento de fontes ficam salvos por domínio na importação por link. |
| **Campo de CSS** | No painel "Colar código", o campo "CSS (opcional)" é aplicado junto com o HTML. |
| **.zip, .mhtml, .eml** | "Carregar arquivo" aceita `.html`, `.zip` (com o `index.html` e os assets), `.mhtml/.mht` (página salva pelo navegador) e e-mails `.eml/.emlx`. E-mails do Outlook `.msg` também: o corpo HTML (ou o HTML embutido no RTF que o Outlook grava) é extraído, com as imagens inline. |
| **Nomes semânticos** | Opções → "Nomes semânticos" (ligado). O plugin lê o código da página (ARIA, tags como header/nav/button, `data-testid`/`data-component`, classes BEM e um vocabulário de UI como card, btn, badge, hero, modal; ignora hashes de CSS-in-JS e classes utilitárias do Tailwind) e os textos (aria-label, alt, título interno, texto do botão, label do input, id do ícone) para nomear as camadas no padrão do Figma, como `Header`, `Nav / Menu principal`, `Card / Plano Pro`, `Button / Assinar agora`, `Icon / search`. Textos ficam com o próprio conteúdo. Componentes recebem o tipo (`Pricing`, `Button`) e uma descrição com o número de ocorrências, o seletor CSS e a URL de origem. Cada camada guarda o seletor CSS (pluginData `easyhtml-selector`). Teste: `node "Import HTML/test/semantic-names.test.js"`. |
| **Página limpa** | Opções → "Remover banners de cookies, chats e pop-ups" (ligado): avisos de cookies/LGPD, widgets de chat (Intercom, HubSpot, Zendesk, Crisp, Tawk, JivoChat, Blip…) e pop-ups fixos que cobrem a tela ficam fora do frame. Classes como "cookie-recipe" em conteúdo normal não são afetadas. |
| **PDF → Figma** | "Carregar HTML ou PDF" (ou arraste o arquivo) aceita `.pdf`: cada página vira um frame editável "Página N", no tamanho da página (1 pt = 1 px). Os textos viram camadas de texto editáveis (uma por linha, com negrito/itálico/cor como trechos), com fonte, peso e cor lidos do PDF; desenhos, fotos e fundos ficam numa imagem da página (2×) atrás dos textos, sem o texto duplicado. Até 50 páginas por arquivo. Vários arquivos de uma vez (PDF e HTML misturados) entram na lista e cada um vai para a sua seção. O leitor (pdf.js 3.11.174, cdnjs) só é baixado quando um PDF é aberto. Limitações: vetores não viram camadas vetoriais (ficam na imagem); PDF com senha não abre; texto de PDF escaneado com OCR entra invisível (opacidade 0) sobre a imagem, editável. |
| **Quick actions** | No Figma, `Ctrl/Cmd + /` → easyHTML → digite a URL: importa direto. |
| **Links de protótipo** | Opções → "Prototype links" (ligado). Âncoras `#id` viram *Scroll to* até a seção; links entre páginas importadas (mesmo viewport e tema) viram *Navigate to*, inclusive quando a página de destino é importada depois. O primeiro frame vira ponto de partida do fluxo. Com vários frames, eles ficam numa Section (telas de protótipo de verdade). |
| **Importar páginas linkadas** | Depois de "Importar por link", aparece "Páginas linkadas" com os links do mesmo site: marque e clique em "Importar páginas selecionadas" (até 20). Os links entre elas já saem ligados. |
| **Hover como componente** | Opções → "Hover effects as components" (ligado). Cada efeito `:hover` vira um component set com variantes `State=Default` e `State=Hover` (While hovering → Change to), numa Section "Hover components". Se a página tem `transition` nas propriedades que mudam, a troca usa Smart Animate com a duração e o easing da página; sem transition, é instantânea. |
| **Overflow com scroll** | Containers com `overflow: auto/scroll` e conteúdo maior que a caixa viram frames com clip e *Overflow scrolling* (vertical, horizontal ou ambos), com o conteúdo inteiro dentro. |
| **Fixed e sticky** | `position: fixed` vira *Fix position when scrolling* no frame da página. `position: sticky` usa sticky do Figma quando a API permite; sticky que fica grudado desde o topo vira fixed; os demais rolam normalmente (limitação da API de plugins). |
| **MCP para agentes de código** | Claude Code, Claude Desktop, Cursor, Codex e VS Code mandam HTML, um arquivo `.html` ou um link direto para o Figma. Rode o servidor `mcp/server.js` (Node 18+, sem dependências; instruções em [`mcp/README.md`](../mcp/README.md)) e, no plugin, ligue Opções → "Conectar agentes (MCP)". O agente recebe de volta quantos frames foram criados e os nomes. |

### Recursos do plano PRO do html.to.design

| Recurso | Como usar |
|---|---|
| **Importação em lote** | Cole uma lista de links no campo "Importar por link" (um por linha, ou separados por espaço/vírgula; até 10.000). A lista aparece abaixo, dá para remover itens ou adicionar mais com Enter. "Importar N páginas" importa uma por vez, cada página na sua própria **seção**, em todos os viewports e temas marcados. Também funciona escolhendo vários arquivos em "Carregar arquivo". Páginas que falham ficam na lista com o motivo; "Cancelar" para depois da página atual. |
| **Re-importar** | Todo frame/seção importado guarda de onde veio. Selecione-o e clique **Re-importar** no painel direito do Figma (seção Plugins): o plugin baixa a página de novo (ou usa o HTML guardado) com os mesmos viewports, modo e tema, e troca o frame antigo pelo novo no mesmo lugar. Com o plugin aberto, a barra "Re-importar seleção" faz o mesmo. HTML colado acima de ~500 KB não é guardado; nesse caso é preciso carregar o arquivo de novo. |
| **Imagens em alta resolução** | Opções → "Imagens em alta resolução (mais lento)": usa a maior versão que a página declara (`srcset`, `<picture>`, `data-src`/lazy-load, `image-set()`), até o limite de 4096 px do Figma. |
| **Melhorar importação** | Selecione um import (ou uma imagem) e clique **Melhorar importação** no painel direito: baixa as versões em alta resolução das imagens e só troca quando a nova é maior, mantendo recorte e escala. |

As opções ficam salvas entre sessões (`figma.clientStorage`).

### Proxy para importar por link

O plugin roda num iframe e a maioria dos sites não libera CORS. Sem configurar nada, ele baixa a página por proxies públicos gratuitos (dá para desligar em Opções). Para mais velocidade e para sites pesados em JavaScript, publique o proxy próprio da pasta `proxy/` (veja `proxy/README.md`, um comando, plano gratuito da Cloudflare) e cole o endereço em Opções → Proxy, no formato `https://seu-proxy.workers.dev/?url=`. Se nada funcionar, capture a página com a extensão e cole no plugin.

## Como usar

1. Abra o plugin
2. Cole o HTML (gerado seguindo o padrão figma-html)
3. O plugin detecta automaticamente os `.slide-frame` ou `.slide`
4. Clique em **Importar para o Figma**
5. Os frames aparecem na página atual, selecionados e centralizados

## Extensão de navegador

Para páginas logadas, com JavaScript ou que o link não alcança, use a extensão em [`../browser-extension/`](../browser-extension/README.md). Ela captura a página como você está vendo (página inteira, elementos selecionados ou um fluxo de várias telas) e gera um pacote `easyhtml-capture` (formato em [`../browser-extension/FORMAT.md`](../browser-extension/FORMAT.md)).

No plugin:

- **Colar:** depois de capturar, pressione Ctrl/Cmd+V em qualquer lugar da janela do plugin. O pacote não aparece no campo de texto (pode ter dezenas de MB); o plugin mostra um resumo, como "Captura da extensão (fluxo): 3 telas — app.exemplo.com".
- **Arquivo:** use **Carregar arquivo** com o `.easyhtml.json` salvo pela extensão, ou arraste o arquivo para a janela do plugin.

Cada tela é renderizada na largura em que foi capturada (os viewports de Opções são ignorados). Elementos selecionados viram um frame cada, na ordem em que foram escolhidos; num fluxo, os frames são numerados ("1. Login", "2. Início") e ficam lado a lado. Iframes de outros domínios, que a extensão não consegue copiar, viram um retângulo cinza "iframe (não capturado)".

Teste automatizado: `node "Import HTML/test/capture-import.test.js"` (precisa do Playwright com Chromium).

## Bateria de testes que simula o Figma

`node "Import HTML/test/figma-sim/run.js"` roda 35 casos, cobrindo todas as entradas (colar, arquivo, zip, mhtml, eml, PDF, captura da extensão, link com e sem CORS, proxy, lote, re-importar, ação rápida, Melhorar importação, 3 viewports, tema claro e escuro) e edge cases como imagens em vários formatos, gradientes fora de 0–100%, RTL/CJK/emoji, HTML malformado, sprites SVG, sticky/fixed, pseudo-elementos, nomes de token inválidos e uma página pesada. A `ui.html` e o `code.js` reais rodam ligados como no Figma, com as regras da API medidas no Figma real. Detalhes em `Import HTML/test/figma-sim/README.md`. Antes de publicar, rode também `node "Import HTML/test_syntax.js"`.

## O que é importado

| Classe HTML         | Nó no Figma                              |
|---------------------|------------------------------------------|
| `.slide-frame`      | Frame 1152×648, bg dark, padding 52/68  |
| `.col2`             | Frame horizontal, 2 colunas iguais      |
| `.col240` / `.col420` | Frame horizontal, colunas 2:3 / 3:2  |
| `.g2` / `.g3` / `.g4` | Grid 2, 3 ou 4 colunas com wrap     |
| `.card`             | Frame vertical, s1, borda b1, r10       |
| `.card` + `.card-ac/gn/am/bl` | Card com borda esquerda colorida |
| `.card-ac` (standalone) | Card preenchido roxo              |
| `.csm`              | Card pequeno, r8                        |
| `.card-head`        | Frame horizontal, align center          |
| `.card-icon` / `.ic` | Círculo 36×36                          |
| `.chip` + variante  | Frame pill com texto colorido           |
| `.chips`            | Container horizontal wrap               |
| `.hl` + variante    | Callout com borda esquerda colorida     |
| `.step`             | Frame horizontal com step-n + conteúdo  |
| `.step-n` / `.pref-n` | Círculo 26×26 roxo                   |
| `.pref-step`        | Alias de `.step`                        |
| `.pref-path`        | Badge monospace roxo (pill)             |
| `.ri`               | Row item horizontal                     |
| `.ri-dot`           | Círculo 20×20 roxo                      |
| `.anno`             | Annotation horizontal                   |
| `.tl` / `.tli` / `.tld` | Timeline horizontal + itens       |
| `.gtag` / `.nota` / `.datum` | Badge colorido monoespaçado  |
| `.atag` / `.d-gn` / `.d-am` / `.d-ac` | Badge colorido monoespaçado (variantes) |
| `.acline`           | Retângulo 48×3 roxo                     |
| `.divh`             | Retângulo 1px cinza (divider)           |
| `h1` `h2` `h3`      | Text nodes com tipografia mapeada       |
| `.lbl` `.body` `.bsm` `.mono` | Text nodes com estilos corretos |
| `.bench-card` / `.bench-label` | Cards de benchmark            |

## O que não é importado

- `.slide-label`, `.slide-sep`, `.slide-num` → descartados automaticamente
- `.phone-mini`, `.pm-screen`, `.bench-img` → placeholder rectangle
- Pseudo-elementos (`::before`, `::after`) → não existe no DOM
- Formatação inline (`<b>`, `<strong>`) → texto mesclado sem bold (o walker consolida `textContent` antes de enviar ao plugin)
- Animações CSS → ignoradas
- Imagens base64 → placeholder rectangle

## Fontes necessárias

O plugin carrega automaticamente:
- **Inter** (Light, Regular, Medium, SemiBold, Bold) — obrigatório
- **JetBrains Mono** → fallback para Roboto Mono → Courier New → Inter

Para melhor resultado, instale o JetBrains Mono: https://www.jetbrains.com/lp/mono/

## Estrutura dos arquivos

```
figma-html-plugin/
├── manifest.json   — metadados do plugin
├── code.js         — lógica de criação de nós (roda no Figma)
├── ui.html         — interface + parser de HTML (roda no browser)
└── README.md       — este arquivo
```
