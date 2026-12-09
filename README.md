# easyHTML: HTML to Figma

Imports HTML (a URL, an uploaded file or pasted code) into Figma as editable design: frames with auto layout, components and variants, variables, styles and semantic layer names.

## Packages

| Folder | What it is |
|---|---|
| [`Import HTML/`](Import%20HTML/) | The Figma plugin (`manifest.json`, `code.js`, `ui.html`). Load it in Figma Desktop via Plugins > Development > Import plugin from manifest. |
| [`browser-extension/`](browser-extension/) | Chrome/Edge extension that captures already-rendered pages. |
| [`mcp/`](mcp/) | Local MCP server (Node 18+) so coding agents can send HTML or links to Figma. |
| [`proxy/`](proxy/) | Cloudflare Workers proxy for fetching remote pages. |

## Tests

```sh
node "Import HTML/test_syntax.js"
node "Import HTML/test/figma-sim/run.js"
node mcp/test/run.js
node browser-extension/test/run.js
```

## License

[MIT](LICENSE)
