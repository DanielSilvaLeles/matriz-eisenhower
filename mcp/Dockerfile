# Servidor MCP da Matriz - Node roda os .ts direto (type stripping), sem build.
# Contexto de build = RAIZ do repositório (ver deploy/docker-compose.snippet.yml):
# o servidor reusa as regras puras de src/domain, as mesmas do app.
FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY mcp/package.json mcp/package-lock.json ./mcp/
RUN cd mcp && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src/domain ./src/domain
COPY mcp/src ./mcp/src

USER node
EXPOSE 5003

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-5003}/health" >/dev/null || exit 1

CMD ["node", "mcp/src/server.ts"]
