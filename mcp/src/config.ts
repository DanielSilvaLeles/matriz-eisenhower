/**
 * Configuração só por variável de ambiente (o `.env` da VPS, nunca o
 * repositório). Falha na partida, com mensagem clara, se faltar algo - mesmo
 * princípio de `api/src/config.ts`.
 */
export interface Config {
  readonly port: number
  readonly host: string
  /**
   * Endereço público, sem barra no fim: emissor do OAuth e base do `/mcp`.
   * Pode ter caminho (ex.: https://mcp.leles.tec.br/matriz - um host para
   * vários servidores MCP, um caminho por servidor).
   */
  readonly publicUrl: string
  /** Origem do endereço público (https://mcp.leles.tec.br). */
  readonly publicOrigin: string
  /** Caminho do endereço público ('/matriz', ou '' na raiz do host). */
  readonly basePath: string
  /** API da matriz (api/) na rede interna do compose, ex.: http://matriz-api:5002/matriz */
  readonly apiUrl: string
  readonly apiKey: string
  /** Frase digitada na tela de autorização, no navegador - nunca num chat. */
  readonly ownerPassword: string
  /** Segredo que assina os tokens. Trocar o valor desconecta todo mundo. */
  readonly tokenSecret: string
  /** Para onde o OAuth pode devolver o código (callback do Claude). */
  readonly allowedRedirectUris: readonly string[]
  /** Nome do "aparelho" gravado em cada mudança feita pelo Claude. */
  readonly deviceName: string
}

const MIN_SECRET_LENGTH = 32
const MIN_PASSWORD_LENGTH = 16

export const DEFAULT_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = []
  const publicUrl = (env['MCP_PUBLIC_URL'] ?? '').replace(/\/+$/u, '')
  const apiUrl = (env['MATRIZ_API_URL'] ?? '').replace(/\/+$/u, '')
  const apiKey = env['MATRIZ_API_KEY'] ?? ''
  const ownerPassword = env['MCP_OWNER_PASSWORD'] ?? ''
  const tokenSecret = env['MCP_TOKEN_SECRET'] ?? ''

  if (!/^https:\/\/[^/]+(\/.*)?$/u.test(publicUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/u.test(publicUrl)) {
    problems.push('MCP_PUBLIC_URL ausente ou sem https')
  }
  if (!/^https?:\/\//u.test(apiUrl)) problems.push('MATRIZ_API_URL ausente')
  if (apiKey.length < MIN_SECRET_LENGTH) problems.push('MATRIZ_API_KEY ausente ou curta demais')
  if (ownerPassword.length < MIN_PASSWORD_LENGTH) {
    problems.push(`MCP_OWNER_PASSWORD ausente ou curta demais (mínimo ${MIN_PASSWORD_LENGTH} caracteres)`)
  }
  if (tokenSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`MCP_TOKEN_SECRET ausente ou curta demais (mínimo ${MIN_SECRET_LENGTH} caracteres)`)
  }
  const port = Number(env['PORT'] ?? '5003')
  if (!Number.isInteger(port) || port <= 0) problems.push('PORT inválida')
  if (/[?#]/u.test(publicUrl)) problems.push('MCP_PUBLIC_URL não pode ter ? nem #')
  if (problems.length > 0) throw new Error(`configuração inválida: ${problems.join('; ')}`)
  const parsedUrl = new URL(publicUrl)

  const redirects = (env['MCP_ALLOWED_REDIRECT_URIS'] ?? '')
    .split(',')
    .map((uri) => uri.trim())
    .filter((uri) => uri !== '')

  return {
    port,
    host: env['HOST'] ?? '0.0.0.0',
    publicUrl,
    publicOrigin: parsedUrl.origin,
    basePath: parsedUrl.pathname.replace(/\/+$/u, ''),
    apiUrl,
    apiKey,
    ownerPassword,
    tokenSecret,
    allowedRedirectUris: redirects.length > 0 ? redirects : DEFAULT_REDIRECT_URIS,
    deviceName: env['MCP_DEVICE_NAME'] ?? 'Claude',
  }
}
