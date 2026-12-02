# figma-html importer

Plugin do Figma para importar HTML gerado pelo sistema figma-html diretamente como nós editáveis — sem o html.to.figma.

## Como instalar (desenvolvimento local)

1. Abra o Figma Desktop (não funciona no browser)
2. Menu: **Plugins → Development → Import plugin from manifest...**
3. Selecione o arquivo `manifest.json` desta pasta
4. O plugin aparece em: **Plugins → Development → figma-html importer**

## Como usar

1. Abra o plugin
2. Cole o HTML (gerado seguindo o padrão figma-html)
3. O plugin detecta automaticamente os `.slide-frame` ou `.slide`
4. Clique em **Importar para o Figma**
5. Os frames aparecem na página atual, selecionados e centralizados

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
