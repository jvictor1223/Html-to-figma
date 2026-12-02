# easyHTML — extensão de navegador (Chrome / Edge)

Captura a página que você está vendo — **inclusive páginas logadas e o estado atual** (formulários preenchidos, menus abertos, tema escuro) — e gera um arquivo `.easyhtml.json` que o plugin **easyHTML** do Figma importa. Também captura só os elementos que você escolher ou um **fluxo** de várias telas.

O formato do arquivo está descrito em [`FORMAT.md`](FORMAT.md).

## Instalação (modo desenvolvedor)

1. Abra `chrome://extensions` (no Edge: `edge://extensions`).
2. Ative **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e selecione a pasta `browser-extension`.
4. (Opcional) Fixe o ícone do easyHTML na barra de ferramentas.

Não há etapa de build nem dependências.

## Como usar

Clique no ícone da extensão para abrir o popup.

### Capturar página inteira
Clique em **Capturar página inteira**. Ao terminar, o popup mostra o tamanho da captura e dois botões:
- **Copiar para o Figma** — copia o JSON. No Figma, abra o plugin e cole (Ctrl/Cmd+V).
- **Baixar .easyhtml.json** — salva o arquivo, que pode ser carregado no plugin.

A opção **Rolar a página antes para carregar imagens lazy** rola a página até o fim (em passos) e volta à posição original antes de capturar, para disparar o carregamento preguiçoso de imagens. A escolha fica salva.

### Selecionar elementos
Clique em **Selecionar elementos** (o popup fecha). Na página:
- passe o mouse para destacar um elemento (caixa + tag/classe/tamanho);
- **clique** para escolher; **Shift+clique** para escolher vários (ou desmarcar);
- **↑ (seta para cima)** troca o último escolhido pelo elemento pai;
- **Enter** ou o botão **Capturar N elementos** captura; **Esc** cancela.

Depois da captura, a própria barra na página oferece **Copiar para o Figma** e **Baixar**. No Figma, cada elemento escolhido vira um frame (na ordem da escolha). Elementos dentro de shadow DOM são marcados no host mais próximo.

### Gravar fluxo
1. Clique em **● Gravar fluxo**. A tela atual é capturada e aparece na página a barra **● Gravando fluxo — N telas**.
2. Navegue normalmente: cada página carregada e cada mudança de URL em SPAs (pushState/popstate) é capturada automaticamente ~0,8 s depois. Telas idênticas em sequência (mesma URL e mesmo DOM) são ignoradas.
3. Use **Capturar esta tela** para registrar estados que não mudam a URL (um modal aberto, uma aba trocada).
4. Clique em **Parar** na barra da página para obter **Copiar para o Figma / Baixar / Descartar** ali mesmo — ou, no popup, **Parar → Exportar fluxo** (ou **Descartar**).

No Figma, as telas viram frames lado a lado, nomeados `"1. Título"`, `"2. Título"`…

As telas ficam em IndexedDB da extensão (sem limite de cota, permissão `unlimitedStorage`) até você exportar uma nova gravação ou descartar. O número de telas aparece no badge do ícone durante a gravação.

### Atalho de teclado
**Alt+Shift+F** captura a página inteira da aba ativa, **baixa automaticamente** o `.easyhtml.json` e mostra na página a barra com **Copiar para o Figma** (copiar exige um clique seu: o navegador não permite escrever na área de transferência a partir de um atalho de extensão sem gesto na página). O badge mostra `…` durante a captura, `✓` ao terminar e `!` em caso de erro. O atalho pode ser alterado em `chrome://extensions/shortcuts`.

## O que é capturado

- **HTML** a partir de uma cópia — a página real não é alterada. Sem `<script>`, atributos `on*`, `javascript:` ou `<link rel=preload/prefetch>`; `<meta>` de CSP removido.
- `<base href>` com a URL da página e todas as URLs absolutas (`href`, `src`, `srcset`, `poster`, `action`, `xlink:href`, `url()` em `style`).
- **Todo o CSS aplicado**, em `<style data-easyhtml-css>`: folhas `<link>`/`<style>`, regras inseridas por CSS-in-JS (`insertRule`), `adoptedStyleSheets` (documento e shadow roots), folhas cross-origin (baixadas pelo service worker) e `@import` recursivo. `url()` ficam absolutas.
- **Imagens** (`<img>` via `currentSrc`, `<image>` de SVG, `poster`, e imagens de fundo efetivamente usadas) como `data:` URI, baixadas **com os cookies do usuário** — funciona em páginas logadas. Limite de ~8 MB por imagem e ~60 MB no total; acima disso a URL absoluta é mantida.
- **Estado**: valores de `input`/`textarea`/`select`, checkboxes e rádios; senhas viram `•••` (o valor real nunca sai da página); `<canvas>` e `<video>` viram `<img>` com o frame atual; `<iframe>` do mesmo domínio vira `srcdoc` (até 3 níveis), de outro domínio vira um bloco cinza do mesmo tamanho.
- **Shadow DOM aberto** como Declarative Shadow DOM (`<template shadowrootmode="open">`).
- Classes/atributos de `<html>` e `<body>` (temas escuros), elementos escondidos, viewport (`clientWidth` × `innerHeight`), `devicePixelRatio`, rolagem, esquema de cores, título e URL.

## Limitações

- **Iframes de outro domínio** (vídeos do YouTube, mapas, anúncios, widgets de pagamento) viram um placeholder do mesmo tamanho.
- **Shadow DOM fechado** (`mode: "closed"`) não é acessível: só o conteúdo light DOM do host é capturado.
- **Fontes**: o CSS de `@font-face` vai junto, mas o Figma só usa fontes **instaladas localmente** (ou disponíveis no Figma). Instale as fontes da página para o texto ficar idêntico.
- **Páginas bloqueadas pelo navegador** não podem ser capturadas: `chrome://`, `edge://`, a Chrome Web Store / loja de complementos do Edge, outras extensões e o visualizador de PDF.
- `<canvas>` com conteúdo de outra origem ("tainted") e vídeos protegidos (DRM) não podem ser lidos; viram imagem vazia (ou o poster).
- A rolagem interna de elementos com `overflow: auto` não é preservada (só a da página).
- Captura automática do fluxo só acompanha a aba em que a gravação começou.

## Testes

Requer Node 18+ e Playwright com Chromium já instalados (nada é baixado pelos testes):

```bash
node browser-extension/test/run.js
```

O script sobe dois servidores locais (duas origens: CSS e imagens cross-origin sem CORS, imagem protegida por cookie de "login", CSS-in-JS via `insertRule`, `adoptedStyleSheets`, formulário preenchido, canvas, shadow DOM aberto, iframes same/cross-origin, imagem lazy), carrega a extensão num Chromium headless e verifica: captura de página inteira, seletor de elementos (clique, Shift+clique, ↑, Enter), popup (copiar, baixar, opção persistida), gravação de fluxo (load, pushState, de-dup), atalho de teclado, erro em `chrome://` e, com os servidores **desligados**, renderiza o HTML capturado num iframe `srcdoc` para provar que é autocontido. Screenshots e bundles gerados vão para `$EASYHTML_TEST_OUT` (padrão: `<tmp>/easyhtml-ext-test`). Os servidores são encerrados ao final.

Os ícones são gerados por `node browser-extension/tools/make-icons.js`.

## Arquivos

| Arquivo | Função |
|---|---|
| `manifest.json` | Manifest V3 (permissões, atalho, popup) |
| `background.js` | Service worker: fetch com cookies, orquestração, fluxo, atalho |
| `lib/db.js` | IndexedDB (última captura e telas do fluxo) |
| `popup.html/.css/.js` | Interface do popup |
| `content/serializer.js` | Serializador (injetado sob demanda) |
| `content/ui.js` | Barra na página (shadow root fechado), copiar/baixar |
| `content/picker.js` | Seletor de elementos |
| `content/recorder.js` | Barra de gravação de fluxo |
| `FORMAT.md` | Contrato com o plugin do Figma |
