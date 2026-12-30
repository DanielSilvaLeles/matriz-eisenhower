/**
 * Cliente da API da matriz (api/). O servidor MCP nunca fala com o Postgres:
 * toda leitura e escrita passa pela API, que já cuida da transação, da
 * validação e do checksum (ver api/README.md).
 *
 * Escrita = ler o documento inteiro, aplicar UMA mudança e gravar com a
 * `baseRevision` lida. Se outro aparelho gravou no meio (409 `conflict`),
 * lê de novo e reaplica a mudança sobre o estado novo - até 3 vezes, como o
 * motor de sync do front. Cada item volta para a API exatamente como veio:
 * só o item mudado é substituído, o resto do documento passa intocado.
 */
import type { Note, Person, Task, TaskEvent } from '../../src/domain/schema.ts'

export interface MatrizDocument {
  schemaVersion: number
  tasks: Task[]
  task_events: TaskEvent[]
  people: Person[]
  notes: Note[]
}

export interface StateResponse {
  readonly revision: number
  readonly data: MatrizDocument
}

export class MatrizApiError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Confere só a forma (listas presentes). Os itens NÃO passam pelo zod de
 * propósito: o zod descartaria chaves desconhecidas, e cada item tem que
 * voltar para a API exatamente como veio (ver api/README.md). Quem valida
 * o conteúdo é a própria API, no PUT.
 */
function isDocument(value: unknown): value is MatrizDocument {
  if (!isRecord(value)) return false
  if (value['notes'] === undefined) value['notes'] = []
  return (
    typeof value['schemaVersion'] === 'number' &&
    ['tasks', 'task_events', 'people', 'notes'].every((key) => Array.isArray(value[key]))
  )
}

const MAX_ATTEMPTS = 3
const TIMEOUT_MS = 15_000

export interface MatrizApi {
  read(): Promise<StateResponse>
  /**
   * `change` recebe o documento lido e o altera no lugar, devolvendo o que
   * a ferramenta vai responder. Pode ser chamada mais de uma vez (conflito),
   * por isso não pode ter efeito fora do documento.
   */
  write<T>(change: (doc: MatrizDocument) => T): Promise<T>
}

export function createMatrizApi(baseUrl: string, apiKey: string, fetchImpl: typeof fetch = fetch): MatrizApi {
  async function call(method: 'GET' | 'PUT', body?: unknown): Promise<Record<string, unknown>> {
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}/v1/state`, {
        method,
        headers: {
          'X-Api-Key': apiKey,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      throw new MatrizApiError('offline', `API da matriz fora do ar: ${error instanceof Error ? error.message : String(error)}`)
    }
    let json: unknown
    try {
      json = await response.json()
    } catch {
      throw new MatrizApiError('server', `API da matriz respondeu ${response.status} sem JSON`)
    }
    if (!isRecord(json)) throw new MatrizApiError('server', 'resposta inesperada da API')
    if (json['ok'] !== true) {
      const code = typeof json['error'] === 'string' ? json['error'] : 'server'
      throw new MatrizApiError(code, `API da matriz recusou (${response.status} ${code})`)
    }
    return json
  }

  async function read(): Promise<StateResponse> {
    const record = await call('GET')
    const revision = record['revision']
    const data = record['data']
    if (typeof revision !== 'number' || !isDocument(data)) {
      throw new MatrizApiError('server', 'documento da API sem revision/data')
    }
    return { revision, data }
  }

  async function write<T>(change: (doc: MatrizDocument) => T): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const { revision, data } = await read()
      const result = change(data)
      try {
        await call('PUT', { baseRevision: revision, data })
        return result
      } catch (error) {
        if (error instanceof MatrizApiError && (error.code === 'conflict' || error.code === 'busy') && attempt < MAX_ATTEMPTS) {
          continue
        }
        throw error
      }
    }
  }

  return { read, write }
}
