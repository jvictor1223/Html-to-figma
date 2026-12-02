# easyHTML MCP — do agente de código direto para o Figma

Servidor [MCP](https://modelcontextprotocol.io) que deixa **Claude Code, Claude Desktop, Cursor, Codex e VS Code (Copilot)** mandarem HTML, um arquivo `.html` ou um link para o Figma, usando o plugin easyHTML. É o equivalente ao "MCP for Claude, Cursor, Codex and VS Code" do html.to.design.

- Node 18 ou mais novo, **sem dependências** (nada de `npm install`).
- Funciona com o plugin aberto no Figma Desktop.
- O agente recebe de volta quantos frames foram criados, os nomes, e o que mais foi gerado (variáveis, estilos, componentes).

## Como funciona

```
agente ──stdio (MCP)──▶ mcp/server.js ◀──HTTP localhost:3845── plugin easyHTML (Figma)
```

1. O agente chama uma ferramenta (`import_html`, `import_file`, `import_url`).
2. O servidor coloca o pedido numa fila.
3. O plugin, com **Opções → "Conectar agentes (MCP)"** ligado, consulta a fila a cada 1,5 s, renderiza o HTML, importa no Figma e devolve o resultado.
4. A ferramenta responde ao agente (espera até 60 s; dá para mudar com `wait_seconds`).

## 1. Ligar o plugin

1. Abra o easyHTML no Figma Desktop (**Plugins → Development → figma-html importer**).
2. Clique na engrenagem (Opções) e ligue **Conectar agentes (MCP)**.
3. Na parte de baixo do plugin aparece **"Agente conectado"** (servidor rodando) ou **"Aguardando servidor MCP"** (o agente ainda não iniciou o servidor).

A opção fica salva; nas próximas vezes basta abrir o plugin. Deixe a janela do plugin aberta enquanto o agente trabalha.

## 2. Registrar o servidor no seu agente

Troque `/caminho/para/Html-to-figma` pelo caminho onde o repositório está.

### Claude Code

```bash
claude mcp add easyhtml -- node /caminho/para/Html-to-figma/mcp/server.js
```

Para valer em todos os projetos: `claude mcp add --scope user easyhtml -- node /caminho/para/Html-to-figma/mcp/server.js`. Confira com `/mcp` dentro do Claude Code.

### Claude Desktop

Em **Settings → Developer → Edit Config** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "easyhtml": {
      "command": "node",
      "args": ["/caminho/para/Html-to-figma/mcp/server.js"]
    }
  }
}
```

Reinicie o Claude Desktop depois de salvar.

### Cursor

Crie `.cursor/mcp.json` no projeto (ou `~/.cursor/mcp.json` para todos os projetos):

```json
{
  "mcpServers": {
    "easyhtml": {
      "command": "node",
      "args": ["/caminho/para/Html-to-figma/mcp/server.js"]
    }
  }
}
```

### Codex (CLI e extensão)

Em `~/.codex/config.toml`:

```toml
[mcp_servers.easyhtml]
command = "node"
args = ["/caminho/para/Html-to-figma/mcp/server.js"]
```

Ou: `codex mcp add easyhtml -- node /caminho/para/Html-to-figma/mcp/server.js`.

### VS Code (GitHub Copilot, modo agente)

Crie `.vscode/mcp.json` no projeto:

```json
{
  "servers": {
    "easyhtml": {
      "type": "stdio",
      "command": "node",
      "args": ["/caminho/para/Html-to-figma/mcp/server.js"]
    }
  }
}
```

No Windows, use barras normais ou duplas no caminho (`C:/Users/voce/Html-to-figma/mcp/server.js`).

## 3. Usar

Peça em linguagem natural, por exemplo:

- "Cria uma landing page de um app de finanças e manda pro Figma em desktop e mobile."
- "Importa `http://localhost:5173/pricing` no Figma com tema claro e escuro."
- "Manda o arquivo `dist/email.html` pro Figma."

### Ferramentas

| Ferramenta | Parâmetros | O que faz |
|---|---|---|
| `import_html` | `html` (obrigatório), `css`, `name`, `base_url`, `viewports`, `theme`, `wait_seconds` | Importa o HTML. `css` vai para o campo "CSS (opcional)" do plugin. `base_url` resolve caminhos relativos (ex.: `http://localhost:3000/`). |
| `import_file` | `path` (obrigatório), `css`, `name`, `viewports`, `theme`, `wait_seconds` | Lê um `.html` do disco (economiza tokens em arquivos grandes). CSS em `<link rel="stylesheet">` relativo, imagens e fontes locais são embutidos automaticamente. |
| `import_url` | `url` (obrigatório), `viewports`, `theme`, `wait_seconds` | O plugin baixa a página (igual a "Importar por link"; sites que bloqueiam CORS precisam do proxy em Opções). Servidores `localhost` funcionam direto. |
| `get_status` | `job_id` (opcional) | Diz se o plugin está conectado (consultou nos últimos 5 s), o tamanho da fila e, com `job_id`, o resultado de um pedido. |

- `viewports`: lista com `desktop` (1440), `tablet` (768), `mobile` (375). Um frame por viewport.
- `theme`: `auto`, `light`, `dark` ou `both` (um frame por tema, com modo Dark nas variáveis).
- Viewports e tema valem **só para aquele pedido**; as Opções do plugin não mudam.
- Sem esses parâmetros, valem as Opções atuais do plugin (variáveis, componentes, hover, links de protótipo etc. também).
- Se o plugin não estiver aberto, o pedido fica na fila e é importado assim que você ligar "Conectar agentes (MCP)". O agente recebe a mensagem "queued…".

## Configuração

| Variável de ambiente | Padrão | Para quê |
|---|---|---|
| `EASYHTML_MCP_PORT` | `3845` | Porta HTTP local. O plugin sempre consulta a 3845, então mude só para testes. |
| `EASYHTML_MCP_HOST` | `127.0.0.1` | Interface de rede (deixe local). |
| `EASYHTML_MCP_ALLOW_ORIGIN` | — | `*` desliga a checagem de origem (depuração). |

Exemplo no Claude Code: `claude mcp add easyhtml -e EASYHTML_MCP_PORT=3845 -- node /caminho/mcp/server.js`.

### Vários agentes ao mesmo tempo

Se dois agentes iniciarem o servidor (ex.: Claude Code e Cursor), o primeiro fica com a porta e o segundo **repassa** os pedidos para ele. Tudo chega no mesmo plugin. Se a porta estiver ocupada por outro programa, o MCP continua respondendo, `get_status` explica o problema e o servidor tenta de novo a cada 10 s.

### Segurança

- O servidor só escuta em `127.0.0.1`.
- As rotas `/jobs` exigem o cabeçalho `X-EasyHTML-Client`, o que força uma checagem CORS: sites abertos no navegador não conseguem ler nem pegar pedidos da fila. São aceitas só as origens do plugin (`null`), `*.figma.com` e `localhost`.
- O canal MCP é o stdout; os logs vão para o stderr.

## Rotas HTTP (para quem quiser integrar outra coisa)

| Rota | Resposta |
|---|---|
| `GET /health` | `{ ok, name, version, pluginConnected, queue, running }` |
| `GET /jobs/next?client=<id>` | Próximo pedido (`200`, JSON `{ id, kind, html?, css?, url?, baseUrl?, name?, viewports?, theme? }`) ou `204`. Com `&busy=1`, só registra que o plugin está vivo. |
| `POST /jobs/:id/result` | Corpo `{ ok, count, frames, summary, nodeId, error }`. |
| `POST /jobs` | Corpo `{ kind: "html"\|"url", payload }` → `{ id }` (usado no modo repasse). |
| `GET /jobs/:id` | Estado do pedido. |

## Testes

```bash
node mcp/test/run.js       # protocolo MCP + ponte HTTP (sem navegador)
node mcp/test/ui.test.js   # ponta a ponta com o ui.html no Chromium (precisa do Playwright)
```

## Problemas comuns

- **"Aguardando servidor MCP" no plugin**: o agente ainda não iniciou o servidor. Abra o agente (o servidor sobe com ele) ou rode `node mcp/server.js` num terminal para testar.
- **O agente diz "queued"**: o plugin não está aberto ou a opção está desligada.
- **A porta 3845 está ocupada**: veja `get_status`; feche o outro programa.
- **Acesso a localhost**: o `manifest.json` libera `http://localhost:3845` em `devAllowedDomains` (plugin em desenvolvimento), além de `allowedDomains: ["*"]`.
