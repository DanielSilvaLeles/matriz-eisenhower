/**
 * OAuth 2.1 mínimo para um conector personalizado do Claude, de UM usuário.
 *
 * O Claude descobre tudo sozinho (metadados em /.well-known), registra-se
 * por DCR e abre a tela /authorize no navegador do dono, que digita a frase
 * de acesso (MCP_OWNER_PASSWORD). Nenhuma chave passa por chat.
 *
 * Sem banco: códigos e tokens são carimbados com HMAC-SHA256
 * (MCP_TOKEN_SECRET), com tipo e validade dentro. Consequências aceitas
 * para um app de uma pessoa:
 *  - trocar MCP_TOKEN_SECRET desconecta tudo de uma vez (é a "revogação");
 *  - o código de autorização é de uso único só enquanto o processo estiver
 *    no ar (a lista de usados fica em memória) - ele vale 60 s, então um
 *    reinício no meio não abre brecha que importe;
 *  - o `client_id` do DCR é o próprio registro assinado (as redirect_uris
 *    vão dentro), então não precisa guardar cliente nenhum.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

export const ACCESS_TOKEN_TTL_S = 60 * 60
export const REFRESH_TOKEN_TTL_S = 60 * 60 * 24 * 30
export const CODE_TTL_S = 60

type TokenType = 'client' | 'code' | 'access' | 'refresh'

interface Claims {
  readonly typ: TokenType
  readonly exp?: number
  readonly jti?: string
  readonly [key: string]: unknown
}

function isClaims(value: unknown): value is Claims {
  if (typeof value !== 'object' || value === null || !('typ' in value)) return false
  const exp = 'exp' in value ? value.exp : undefined
  return typeof value.typ === 'string' && (exp === undefined || typeof exp === 'number')
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** Compara pelos SHA-256 (tamanho fixo), sem vazar por tempo. */
export function secretMatches(received: string, expected: string): boolean {
  if (received === '') return false
  return timingSafeEqual(sha256(received), sha256(expected))
}

export class Signer {
  readonly #key: Buffer
  constructor(secret: string) {
    this.#key = createHmac('sha256', secret).update('matriz-mcp/v1').digest()
  }

  sign(claims: Claims): string {
    const payload = b64url(JSON.stringify(claims))
    const mac = createHmac('sha256', this.#key).update(payload).digest('base64url')
    return `${payload}.${mac}`
  }

  /** Devolve as claims se a assinatura, o tipo e a validade baterem; senão `null`. */
  verify(token: string, typ: TokenType, nowS: number = Math.floor(Date.now() / 1000)): Claims | null {
    const [payload, mac, extra] = token.split('.')
    if (payload === undefined || mac === undefined || extra !== undefined) return null
    const expected = createHmac('sha256', this.#key).update(payload).digest()
    const received = Buffer.from(mac, 'base64url')
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return null
    let claims: unknown
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
      return null
    }
    if (!isClaims(claims) || claims.typ !== typ) return null
    if (claims.exp !== undefined && claims.exp <= nowS) return null
    return claims
  }
}

/** PKCE S256: base64url(sha256(verifier)) === challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/u.test(verifier)) return false
  const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const a = Buffer.from(computed)
  const b = Buffer.from(challenge)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function newJti(): string {
  return randomUUID()
}
