# Simulador do Figma (bateria de testes)

Roda a `ui.html` real no Chromium e o `code.js` real num sandbox que imita o do Figma, ligados como no Figma:

- **Sandbox do plugin** (`sandbox.js`): checagens que o Figma faz antes de rodar (SES: `import(`, `<!--`), sintaxe ES2017, realm separado sem `window`, `document`, `atob`, `TextEncoder`, `URL`, `structuredClone`.
- **API do Figma** (`figma-api.js`): versão estrita da API. As regras marcadas `[real]` foram medidas num arquivo real do Figma em 02/12/2026, como cores e paradas de gradiente só em 0–1, `layoutGrow` inteiro, `HUG`/`FILL` só em auto layout, nomes de variável sem `. { } $`, 1 modo por coleção no plano Starter e `createImage` só com PNG/JPEG/GIF. Toda escrita que o Figma recusaria fica registrada, mesmo quando o plugin engole o erro com `try/catch`.
- **UI** (`harness.js`): iframe `data:` com origin `null`, como o do Figma. Um servidor local faz o papel da internet: `/cors/*` responde com CORS, `/nocors/*` sem CORS e `/proxy?url=` age como o Cloudflare Worker.

```bash
node "Import HTML/test/figma-sim/run.js"                    # todos os casos
node "Import HTML/test/figma-sim/run.js" svg,imagens        # só alguns
node "Import HTML/test/figma-sim/run.js" --out /tmp/relatorio
```

O relatório sai em `report.md` e `report.json`, com a árvore de cada import (`*.tree.json`) e um print da UI.

Para o caso de PDF funcionar sem internet, baixe o pdf.js uma vez:
`cd "Import HTML/test/figma-sim/.cache" && npm pack pdfjs-dist@3.11.174 && mkdir pdfjs-dist && tar xzf pdfjs-dist-3.11.174.tgz -C pdfjs-dist --strip-components=1`.
Com internet, o pdf.js vem do cdnjs.

Precisa de Node 18+ e do Playwright (`npm i -g playwright`, depois `npx playwright install chromium`).

## O que o simulador não cobre

- Medidas de texto e o reflow do auto layout: os tamanhos são os do navegador, e o Figma pode quebrar linhas de outro jeito.
- Rede real: sites externos ficam bloqueados de propósito. CORS e proxy são testados contra o servidor local.
- Bibliotecas de equipe (variáveis publicadas) e a CSP exata que o Figma aplica na UI.
