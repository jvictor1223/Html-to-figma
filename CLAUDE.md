# easyHTML: plugin do Figma que importa HTML

Importa HTML (link, arquivo ou código colado) e gera frames com auto layout, componentes, variantes, variáveis, estilos e nomes semânticos. Referência de qualidade: html.to.design. Status de cada recurso: `Import HTML/OBJETIVOS.md`.

## Estrutura
- `Import HTML/`: o plugin (`manifest.json`, `code.js` roda no sandbox do Figma, `ui.html` roda no iframe da UI). Carregado no Figma Desktop via Plugins > Development > Import plugin from manifest.
- `browser-extension/`: extensão Chrome/Edge que captura páginas já renderizadas (contrato em `FORMAT.md`).
- `mcp/`: servidor local (localhost:3845) para agentes (Claude, Cursor, Codex, VS Code) e para o plugin baixar páginas por um Chrome em segundo plano (`/render`).
- `proxy/`: proxy para Cloudflare Workers (`npm install`, `npx wrangler login`, `npm run deploy`).

## Regras
- O Figma rejeita o plugin se `import` seguido de `(` aparecer em qualquer lugar do `code.js` ou do `ui.html`, até em comentários. Rode `node "Import HTML/test_syntax.js"` antes de cada entrega.
- Plano Starter do Figma: só 1 modo por coleção de variáveis.
- Testes automatizados não garantem o Figma Desktop: sempre liste o que o João precisa testar lá.
- Trabalhe em branch + PR; pergunte antes de mesclar em `add-import-html`. Mantenha pasta local e git sincronizados.
- Respostas em português, curtas, informando cada passo.

## Testes
- `node "Import HTML/test_syntax.js"`
- `node "Import HTML/test/figma-sim/run.js"` (simulador do Figma)
- `node "Import HTML/test/capture-import.test.js"`, `pdf-import.test.js`, `semantic-names.test.js`
- `node mcp/test/run.js`, `node mcp/test/ui.test.js`
- `node browser-extension/test/run.js`

## Pendências
1. Publicar o proxy próprio na Cloudflare e usá-lo como padrão no lugar dos proxies públicos.
2. Testar no Figma Desktop sites pesados em JavaScript (apple.com, Sua Reza).
3. Limitações: iframe do YouTube, SVG com foreignObject, quebra de texto, recursos parciais do OBJETIVOS.md.
4. Aproximar auto layout, componentes e tokens do html.to.design.
