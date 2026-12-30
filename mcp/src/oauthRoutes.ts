/**
 * As três rotas do OAuth (ver o topo de oauth/signer.ts para o desenho):
 * POST /register (DCR), GET|POST /authorize (tela da frase) e POST /token.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Config } from './config.ts'
import { FailureLimiter } from './oauth/failureLimiter.ts'
import { ACCESS_TOKEN_TTL_S, CODE_TTL_S, REFRESH_TOKEN_TTL_S, Signer, newJti, pkceMatches, secretMatches } from './oauth/signer.ts'
import { UsedCodes } from './oauth/usedCodes.ts'
import { readBody, sendHtml, sendJson } from './respond.ts'

const AUTH_FIELDS = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'] as const

function nowS(): number {
  return Math.floor(Date.now() / 1000)
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function authorizePage(action: string, params: URLSearchParams, error: string | null): string {
  const hidden = AUTH_FIELDS.map((field) => {
    const value = params.get(field)
    return value === null ? '' : `<input type="hidden" name="${field}" value="${escapeHtml(value)}">`
  }).join('')
  const message = error === null ? '' : `<p class="erro">${escapeHtml(error)}</p>`
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Matriz de Eisenhower · conectar o Claude</title>
<style>body{font:16px system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1rem;color:#1d2430}
input[type=password]{width:100%;padding:.6rem;font-size:1rem;box-sizing:border-box}
button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem}.erro{color:#b42318}</style></head><body>
<h1>Conectar o Claude à Matriz</h1>
<p>O Claude vai poder ler e criar tarefas e anotações na sua matriz. Digite a frase de acesso para liberar.</p>
${message}
<form method="post" action="${escapeHtml(action)}">${hidden}
<label>Frase de acesso<br><input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button type="submit">Liberar acesso</button></form></body></html>`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

interface AuthRequest {
  readonly clientId: string
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly state: string | null
}

export interface OAuthRoutes {
  register(req: IncomingMessage, res: ServerResponse): Promise<void>
  authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>
  token(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** O token de acesso do cabeçalho Authorization vale para este recurso? */
  isAuthorized(req: IncomingMessage): boolean
}

export function createOAuthRoutes(config: Config, resource: string): OAuthRoutes {
  const signer = new Signer(config.tokenSecret)
  const limiter = new FailureLimiter()
  const usedCodes = new UsedCodes()
  const issuer = config.publicUrl
  const action = `${config.basePath}/authorize`

  /** O cliente só vale enquanto a lista permitida ainda cobrir as URIs dele. */
  function clientRedirects(clientId: string): readonly string[] | null {
    const uris = signer.verify(clientId, 'client')?.['redirect_uris']
    if (!isStringList(uris)) return null
    return uris.every((uri) => config.allowedRedirectUris.includes(uri)) ? uris : null
  }

  function parseAuthRequest(params: URLSearchParams): AuthRequest | string {
    const clientId = params.get('client_id') ?? ''
    const redirectUri = params.get('redirect_uri') ?? ''
    const redirects = clientRedirects(clientId)
    if (redirects === null) return 'Cliente desconhecido. Remova o conector e adicione de novo.'
    if (!redirects.includes(redirectUri)) return 'Endereço de retorno não permitido.'
    const responseType = params.get('response_type')
    if (responseType !== null && responseType !== 'code') return 'response_type não suportado.'
    const codeChallenge = params.get('code_challenge') ?? ''
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9\-_]{43}$/u.test(codeChallenge)) {
      return 'PKCE (S256) é obrigatório.'
    }
    const requested = params.get('resource')
    if (requested !== null && requested !== resource && requested !== issuer) return 'Recurso pedido não é este servidor.'
    return { clientId, redirectUri, codeChallenge, state: params.get('state') }
  }

  function issueTokens(clientId: string): Record<string, unknown> {
    const now = nowS()
    return {
      access_token: signer.sign({ typ: 'access', aud: resource, exp: now + ACCESS_TOKEN_TTL_S }),
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: signer.sign({ typ: 'refresh', cid: clientId, exp: now + REFRESH_TOKEN_TTL_S, jti: newJti() }),
      scope: 'matriz',
    }
  }

  /** Erro do /token, ou `null` quando o pedido é bom. */
  function tokenProblem(form: URLSearchParams): [string, string] | null {
    const grant = form.get('grant_type')
    const clientId = form.get('client_id') ?? ''
    if (grant === 'authorization_code') {
      const claims = signer.verify(form.get('code') ?? '', 'code')
      if (claims === null) return ['invalid_grant', 'código inválido ou vencido']
      if (claims['cid'] !== clientId || claims['ru'] !== form.get('redirect_uri')) return ['invalid_grant', 'código não é deste cliente']
      if (!pkceMatches(form.get('code_verifier') ?? '', String(claims['cc']))) return ['invalid_grant', 'PKCE não confere']
      if (!usedCodes.consume(String(claims.jti), claims.exp ?? nowS())) return ['invalid_grant', 'código já usado']
      return clientRedirects(clientId) === null ? ['invalid_client', 'cliente desconhecido'] : null
    }
    if (grant === 'refresh_token') {
      const claims = signer.verify(form.get('refresh_token') ?? '', 'refresh')
      const valid = claims !== null && claims['cid'] === clientId && clientRedirects(clientId) !== null
      return valid ? null : ['invalid_grant', 'refresh token inválido ou vencido']
    }
    return ['unsupported_grant_type', 'use authorization_code ou refresh_token']
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(req))
    const problem = tokenProblem(form)
    if (problem === null) sendJson(res, 200, issueTokens(form.get('client_id') ?? ''))
    else sendJson(res, 400, { error: problem[0], error_description: problem[1] })
  }

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown = null
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      body = null
    }
    const record = isRecord(body) ? body : {}
    const uris = record['redirect_uris']
    if (!isStringList(uris) || uris.length === 0 || !uris.every((uri) => config.allowedRedirectUris.includes(uri))) {
      sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'só o retorno do Claude é aceito' })
      return
    }
    const issuedAt = nowS()
    sendJson(res, 201, {
      client_id: signer.sign({ typ: 'client', redirect_uris: uris, iat: issuedAt }),
      client_id_issued_at: issuedAt,
      client_name: typeof record['client_name'] === 'string' ? record['client_name'] : 'Claude',
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
  }

  async function authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const params = req.method === 'POST' ? new URLSearchParams(await readBody(req)) : url.searchParams
    const parsed = parseAuthRequest(params)
    if (typeof parsed === 'string') {
      sendHtml(res, 400, authorizePage(action, new URLSearchParams(), parsed))
    } else if (req.method !== 'POST') {
      sendHtml(res, 200, authorizePage(action, params, null))
    } else if (limiter.isLocked()) {
      sendHtml(res, 429, authorizePage(action, params, 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.'))
    } else if (secretMatches(params.get('password') ?? '', config.ownerPassword)) {
      const code = signer.sign({
        typ: 'code',
        cid: parsed.clientId,
        ru: parsed.redirectUri,
        cc: parsed.codeChallenge,
        exp: nowS() + CODE_TTL_S,
        jti: newJti(),
      })
      const target = new URL(parsed.redirectUri)
      target.searchParams.set('code', code)
      if (parsed.state !== null) target.searchParams.set('state', parsed.state)
      target.searchParams.set('iss', issuer)
      console.log('[matriz-mcp] acesso liberado para um cliente novo')
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' })
      res.end()
    } else {
      limiter.recordFailure()
      console.warn('[matriz-mcp] frase de acesso errada na tela de autorização')
      sendHtml(res, 401, authorizePage(action, params, 'Frase de acesso incorreta.'))
    }
  }

  function isAuthorized(req: IncomingMessage): boolean {
    const match = /^Bearer (\S+)$/iu.exec(req.headers.authorization ?? '')
    const presented = match?.[1]
    if (presented === undefined) return false
    return signer.verify(presented, 'access')?.['aud'] === resource
  }

  return { register, authorize, token, isAuthorized }
}
