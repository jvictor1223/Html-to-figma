# Proxy do easyHTML (Importar por link)

O plugin já tenta proxies públicos sozinho. Este proxy próprio é mais rápido e confiável, e abre a página num Chrome real (Browser Rendering), então sites pesados em JavaScript chegam completos.

## Deploy (uma vez, ~2 minutos)

Precisa de Node.js 18+ e de uma conta gratuita na Cloudflare.

```bash
cd proxy
npm install
npx wrangler login      # abre o navegador para autorizar
npm run deploy
```

No fim aparece o endereço, por exemplo `https://easyhtml-proxy.SEU-NOME.workers.dev`.
No plugin: **Opções → Proxy** → cole `https://easyhtml-proxy.SEU-NOME.workers.dev/?url=`

Para testar: abra `https://easyhtml-proxy.SEU-NOME.workers.dev/?url=https://www.apple.com/` no navegador.

## Detalhes

- `?url=<link>` devolve o arquivo como está. `&render=1` (o plugin usa para a página) devolve o DOM depois do JavaScript, com o lazy-load disparado. O resultado fica 10 minutos em cache.
- Browser Rendering faz parte do plano gratuito, com limite diário de uso. Quando o limite acaba, o proxy faz o download simples.
- Se o deploy reclamar do `[browser]`, apague essas duas linhas do `wrangler.toml` e rode `npm run deploy` de novo. O proxy continua funcionando, só sem renderização.
- Só aceita http(s), bloqueia endereços de rede privada e respostas acima de 15 MB.
