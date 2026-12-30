/**
 * Rotas, com BASE = caminho de MCP_PUBLIC_URL (ex.: /matriz em
 * https://mcp.leles.tec.br/matriz - um host para vários servidores MCP):
 *
 *   GET  BASE/health                                       sem auth
 *   GET  /.well-known/oauth-protected-resource BASE/mcp    RFC 9728 (caminho inserido)
 *   GET  /.well-known/oauth-authorization-server BASE      RFC 8414 (caminho inserido)
 *   POST BASE/register                                     DCR (RFC 7591)
 *   GET  BASE/authorize → tela da frase;  POST → código
 *   POST BASE/token                                        código/refresh → tokens
 *   POST BASE/mcp                                          MCP (HTTP streamable, sem sessão)
 *
 * Os metadados também respondem em BASE/.well-known/... (clientes antigos
 * procuram ali). Os da raiz do host (/.well-known/... sem caminho) ficam para
 * o Nginx decidir: o host é compartilhado entre servidores MCP.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Config } from './config.ts'
import type { MatrizApi } from './matrizApi.ts'
import { createOAuthRoutes } from './oauthRoutes.ts'
import { readBody, sendJson } from './respond.ts'
import { buildServer } from './tools.ts'

export function createHandler(config: Config, api: MatrizApi) {
  const issuer = config.publicUrl
  const base = config.basePath
  const resource = `${issuer}/mcp`
  const resourceMetadataUrl = `${config.publicOrigin}/.well-known/oauth-protected-resource${base}/mcp`
  const oauth = createOAuthRoutes(config, resource)
  const resourceMetadataPaths = new Set([
    `/.well-known/oauth-protected-resource${base}/mcp`,
    `/.well-known/oauth-protected-resource${base}`,
    `${base}/.well-known/oauth-protected-resource`,
    `${base}/.well-known/oauth-protected-resource/mcp`,
  ])
  const authServerPaths = new Set([`/.well-known/oauth-authorization-server${base}`, `${base}/.well-known/oauth-authorization-server`])

  const protectedResource = {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    resource_name: 'Matriz de Eisenhower',
  }
  const authServer = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['matriz'],
    authorization_response_iss_parameter_supported: true,
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!oauth.isAuthorized(req)) {
      sendJson(res, 401, { error: 'invalid_token' }, {
        'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl}"`,
      })
      return
    }
    if (req.method !== 'POST') {
      // Sem sessão, não há fluxo SSE para abrir nem sessão para encerrar.
      sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32_000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' })
      return
    }
    let body: unknown = null
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32_700, message: 'Parse error' }, id: null })
      return
    }
    const server = buildServer({ api, device: config.deviceName })
    // Sem sessionIdGenerator = transporte sem sessão: cada POST é independente.
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const full = url.pathname.replace(/\/+$/u, '') || '/'
    const method = req.method ?? 'GET'

    // /health também na raiz: é o que o HEALTHCHECK do Docker chama, sem saber o caminho público.
    if (method === 'GET' && full === '/health') {
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'GET' && resourceMetadataPaths.has(full)) {
      sendJson(res, 200, protectedResource)
      return
    }
    if (method === 'GET' && authServerPaths.has(full)) {
      sendJson(res, 200, authServer)
      return
    }
    if (full !== base && !full.startsWith(`${base}/`)) {
      sendJson(res, 404, { error: 'not_found' })
      return
    }
    const path = full.slice(base.length) || '/'
    if (path === '/mcp') await handleMcp(req, res)
    else if (path === '/register' && method === 'POST') await oauth.register(req, res)
    else if (path === '/authorize' && (method === 'GET' || method === 'POST')) await oauth.authorize(req, res, url)
    else if (path === '/token' && method === 'POST') await oauth.token(req, res)
    else if (path === '/health' && method === 'GET') sendJson(res, 200, { ok: true })
    else sendJson(res, 404, { error: 'not_found' })
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = performance.now()
    try {
      await route(req, res)
    } catch (error) {
      console.error('[matriz-mcp] erro inesperado:', error)
      if (res.headersSent) res.end()
      else sendJson(res, 500, { error: 'server_error' })
    } finally {
      // Uma linha por requisição - sem corpo, sem query (o código OAuth vai na query), sem cabeçalhos.
      const ms = Math.round(performance.now() - started)
      console.log(`[matriz-mcp] ${req.method ?? '?'} ${(req.url ?? '').split('?')[0]} ${res.statusCode} ${ms}ms`)
    }
  }
}
