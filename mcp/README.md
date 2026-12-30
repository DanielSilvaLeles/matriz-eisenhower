# Servidor MCP da Matriz

Deixa o Claude (claude.ai, app e Claude Duet) ler e criar tarefas e anotações
na Matriz, como **conector personalizado**.

```
Claude (nuvem da Anthropic) → mcp.leles.tec.br/matriz/mcp → matriz-mcp (VPS) → matriz-api → PostgreSQL
```

A chamada sai da nuvem da Anthropic, não da rede da empresa, então o bloqueio
da VPS na empresa não atrapalha (o mesmo raciocínio do proxy do Apps Script).

## Decisões

- **Fala com a API, nunca com o banco.** Escrita = `GET /v1/state` → aplica
  UMA mudança → `PUT /v1/state` com a `baseRevision` lida. A API continua
  sendo o único lugar que grava, com a transação, a validação e o checksum de
  sempre. Se um aparelho gravou no meio (`409 conflict`), relê e reaplica, até
  3 vezes. Cada item volta exatamente como veio: só o item mudado é trocado.
- **As regras são as do app.** `createTask`, `moveTask`, `completeTask`,
  `editTaskFields`, `createNote`, `positionBetween`, `extractTags`,
  `sortTasksForQuadrant` etc. vêm de `src/domain`, importadas direto (por isso
  o build do Docker usa a raiz do repositório como contexto). Mover vai para o
  fim do destino, `#tag` no título vira tag, "Para quem?" alimenta `people`,
  cada mudança gera o evento do histórico - igual ao app.
- **Os aparelhos aceitam o que o Claude grava.** Cada mudança tem
  `updated_at` novo e `device: "Claude"`, então a mesclagem dos aparelhos
  ("vence o mais recente") traz a mudança na próxima sincronização. Os limites
  dos campos são os do zod do front - os testes passam todo documento gravado
  pelo `parseSyncData` da API **e** pelo zod do front, e o teste contra a API
  real confere que o checksum relido bate com o do front.
- **Sem excluir.** Não há ferramenta de excluir tarefa nem anotação. Concluir,
  mover e editar são reversíveis no próprio app.
- **Transporte:** HTTP streamable, sem sessão (cada `POST /mcp` é independente;
  `GET`/`DELETE` devolvem 405).

### Autenticação

Conector personalizado do Claude não aceita cabeçalho fixo, então é OAuth 2.1
de um usuário só, com tudo que o Claude espera: metadados em `/.well-known`,
registro dinâmico de cliente (DCR), PKCE S256 obrigatório e refresh token.

1. O Claude chama `/mcp` sem token, recebe `401` com o endereço dos metadados
   e registra-se em `/register`. Só os retornos do Claude
   (`claude.ai`/`claude.com` `/api/mcp/auth_callback`) são aceitos.
2. O Claude abre `/authorize` **no seu navegador**. Você digita a frase de
   acesso (`MATRIZ_MCP_OWNER_PASSWORD`) uma vez. A frase nunca passa por chat.
3. O Claude troca o código por um token de 1 hora e um refresh de 30 dias, e
   renova sozinho.

**Endereço com caminho.** O host `mcp.leles.tec.br` é para vários servidores
MCP, um caminho por servidor (este é `/matriz`). O servidor lê o caminho de
`MCP_PUBLIC_URL` e publica os metadados no lugar que as RFCs mandam para um
emissor com caminho: `/.well-known/oauth-protected-resource/matriz/mcp` e
`/.well-known/oauth-authorization-server/matriz`. A raiz do host
(`/.well-known/...` sem caminho) não pertence a nenhum servidor.

**Endereço com caminho.** O host `mcp.leles.tec.br` é para vários servidores
MCP, um caminho por servidor (este é `/matriz`). O servidor lê o caminho de
`MCP_PUBLIC_URL` e publica os metadados no lugar que as RFCs mandam para um
emissor com caminho: `/.well-known/oauth-protected-resource/matriz/mcp` e
`/.well-known/oauth-authorization-server/matriz`. A raiz do host
(`/.well-known/...` sem caminho) não pertence a nenhum servidor.

Sem banco de tokens: tudo é assinado com HMAC (`MATRIZ_MCP_TOKEN_SECRET`).
**Para desconectar tudo, troque esse segredo** e reinicie o container. Cinco
frases erradas em 15 minutos travam a tela por 15 minutos.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `resumo_da_matriz` | abertas por quadrante, caixa de entrada, o que pede atenção hoje |
| `listar_tarefas` | filtros: lugar, status, texto (sem acento), tag |
| `criar_tarefa` | sem lugar, vai para a caixa de entrada |
| `mover_tarefa` | entre quadrantes ou de volta à caixa de entrada |
| `concluir_tarefa` / `reabrir_tarefa` | |
| `editar_tarefa` | título, notas, data, para quem, delegação, tags, estrela |
| `listar_anotacoes` / `ler_anotacao` | da mais nova para a mais antiga |
| `criar_anotacao` / `editar_anotacao` | editar acrescenta no fim por padrão |

## Testes

```bash
npm ci && npm ci --prefix api && npm ci --prefix mcp   # o teste usa o zod do front
TZ=America/Sao_Paulo npm test --prefix mcp             # API de mentira
```

Com a API de verdade rodando (ver `api/README.md`), defina `MCP_E2E_API_URL`
e `MCP_E2E_API_KEY` para rodar também `test/realApi.test.ts`. O workflow
`.github/workflows/mcp.yml` faz isso contra um Postgres 15.

## Publicar na VPS (manual)

Nada aqui mexe na API, no banco ou nos outros containers.

1. **DNS:** registro `mcp` no Cloudflare (`mcp.leles.tec.br`), apontando para a
   VPS. É o host de todos os servidores MCP; a Matriz fica em `/matriz`.
2. **Segredos:** acrescente ao `/home/apps/.env` as duas linhas de
   `mcp/.env.example`, com valores gerados na hora.
3. **Compose:** cole `mcp/deploy/docker-compose.snippet.yml` em `services:` e suba:
   ```bash
   $ cd /home/apps/matriz-eisenhower && git pull
   $ cd /home/apps && docker compose config --quiet && docker compose build matriz-mcp && docker compose up -d --no-deps matriz-mcp
   $ curl -s http://127.0.0.1:5003/health    # {"ok":true}
   ```
4. **Nginx + certificado:** `mcp/deploy/nginx-mcp.leles.tec.br.conf` (comandos no cabeçalho).
   ```bash
   $ curl -s https://mcp.leles.tec.br/.well-known/oauth-authorization-server/matriz
   $ curl -s https://mcp.leles.tec.br/.well-known/oauth-protected-resource/matriz/mcp
   $ curl -s -o /dev/null -w "%{http_code}\n" -X POST https://mcp.leles.tec.br/matriz/mcp   # 401
   ```
5. **Cloudflare:** duas regras para o host `mcp.leles.tec.br`, que valem para
   todos os servidores MCP de uma vez:
   - **Sem cache:** Caching → Cache Rules → `http.host eq "mcp.leles.tec.br"` →
     *Bypass cache*. Metadados e tokens nunca podem sair de um cache.
   - **Fora da checagem de robôs:** os servidores da Anthropic parecem robô
     (o mesmo problema do Apps Script, `api/DEPLOY.md` seção 7). WAF → Custom
     rules → `http.host eq "mcp.leles.tec.br"` → **Skip**, marcando *Managed
     rules*, *Rate limiting* e *Super Bot Fight Mode*. No plano Free, o **Bot
     Fight Mode** não aceita exceção por regra: desligue-o (Security → Bots) ou
     deixe o registro `mcp` em DNS-only (nuvem cinza), o que expõe o IP da VPS
     nesse nome. Os caminhos continuam protegidos pelo OAuth.
6. **Conectar:** no Claude, Configurações → Conectores (no Claude Duet,
   Settings → Plugins) → *Add custom connector*, URL
   `https://mcp.leles.tec.br/matriz/mcp`. A tela da frase de acesso abre no
   navegador.

**Desligar:** `docker compose stop matriz-mcp`. A matriz continua igual.
