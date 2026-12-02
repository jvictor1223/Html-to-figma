# Formato de captura `easyhtml-capture` (v1)

Contrato entre a extensão de navegador (`browser-extension/`) e o plugin do Figma (`Import HTML/`).
A extensão gera este JSON; o plugin aceita colando (Ctrl/Cmd+V no campo de colar) ou carregando
o arquivo `.easyhtml.json`.

```json
{
  "format": "easyhtml-capture",
  "version": 1,
  "createdAt": "2026-12-02T20:30:00.000Z",
  "source": "extension",
  "kind": "page | selection | flow",
  "pages": [
    {
      "id": "c1",
      "url": "https://app.exemplo.com/dashboard",
      "title": "Dashboard — Exemplo",
      "capturedAt": "2026-12-02T20:30:00.000Z",
      "viewport": { "width": 1440, "height": 900 },
      "devicePixelRatio": 2,
      "scroll": { "x": 0, "y": 0 },
      "colorScheme": "light | dark",
      "selection": false,
      "html": "<!DOCTYPE html><html>…</html>"
    }
  ]
}
```

## Regras do `html` de cada página

- Documento completo e **autocontido**: sem `<script>`, sem atributos `on*`, sem `<link rel=preload/prefetch/modulepreload>`.
- Primeiro filho do `<head>`: `<base href="{url}">`. Todas as URLs restantes já vêm absolutas.
- Todo o CSS que estava aplicado vira `<style data-easyhtml-css>` (inclusive regras inseridas por CSS-in-JS via `insertRule`, `adoptedStyleSheets` e folhas cross-origin). As `url(...)` de dentro do CSS ficam absolutas. `<link rel=stylesheet>` original é removido.
- Imagens (`<img>`, `srcset` → `currentSrc`, `<image>` de SVG, `poster`) viram `data:` URI quando possível (até ~8 MB por imagem). Assim funcionam em páginas logadas.
- Estado atual da página: `value`/`checked`/`selected` de formulários viram atributos; `<canvas>` vira `<img>` com o frame atual; `<video>` vira `<img>` com o frame atual (ou o poster); `<iframe>` same-origin vira `srcdoc`, cross-origin vira um `<div data-easyhtml-placeholder="iframe">` do mesmo tamanho.
- Shadow DOM aberto vira Declarative Shadow DOM (`<template shadowrootmode="open">`).
- Elementos escondidos continuam no HTML (o plugin decide pelo estilo computado).
- Captura de seleção: o documento inteiro vai junto (para o CSS continuar valendo), e cada elemento escolhido recebe o atributo `data-easyhtml-root="N"` (N = ordem da escolha, a partir de 1). `selection: true` na página.
- Se o elemento escolhido estiver dentro de um shadow root, a marca `data-easyhtml-root` vai no host de light DOM mais próximo (o plugin não procura marcas dentro de shadow DOM).
- `<html>` recebe `data-easyhtml-capture="1"`.
- `viewport.width` = `document.documentElement.clientWidth` (largura de layout sem a barra de rolagem, pois o plugin renderiza sem barra); `viewport.height` = `innerHeight`.

## Como o plugin usa

- Renderiza cada página com a largura `viewport.width` (altura mínima `viewport.height`), ignorando os viewports marcados em Opções.
- Se houver `[data-easyhtml-root]`, cada um vira um frame (na ordem de N); senão, a página inteira.
- `CURRENT_BASE_URL` = `url` da página.
- Nome do frame: `title` (ou host da URL); em `flow`, `"{n}. {title}"`, e os frames ficam lado a lado na ordem.
