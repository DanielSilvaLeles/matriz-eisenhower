/**
 * API da matriz de mentira, em memória, com a MESMA validação da de verdade
 * (`parseSyncData` de api/src/validate.ts) e o MESMO zod do front
 * (src/domain/schema.ts): todo documento que o servidor MCP tenta gravar
 * passa pelos dois. Se o MCP gravar algo que o app recusaria, o teste quebra.
 */
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { noteSchema, personSchema, taskEventSchema, taskSchema } from '../../src/domain/schema.ts'
import { parseSyncData } from '../../api/src/validate.ts'
import type { MatrizDocument } from '../src/matrizApi.ts'

export const API_KEY = 'k'.repeat(40)

export function emptyDoc(): MatrizDocument {
  return { schemaVersion: 2, tasks: [], task_events: [], people: [], notes: [] }
}

export interface FakeApi {
  readonly url: string
  revision: number
  data: MatrizDocument
  puts: number
  /** Simula outro aparelho gravando no meio: na próxima PUT, devolve 409 uma vez. */
  conflictNext: boolean
  close(): Promise<void>
}

function assertFrontAccepts(doc: MatrizDocument): void {
  for (const t of doc.tasks) taskSchema.parse(t)
  for (const e of doc.task_events) taskEventSchema.parse(e)
  for (const p of doc.people) personSchema.parse(p)
  for (const n of doc.notes) noteSchema.parse(n)
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

export async function startFakeApi(initial: MatrizDocument = emptyDoc()): Promise<FakeApi> {
  const state = { revision: 1, data: structuredClone(initial), puts: 0, conflictNext: false }
  const handlePut = (body: { baseRevision: number; data: unknown }, res: ServerResponse): void => {
    if (state.conflictNext) {
      state.conflictNext = false
      state.revision += 1
      send(res, 409, { ok: false, error: 'conflict' })
      return
    }
    if (body.baseRevision !== state.revision) {
      send(res, 409, { ok: false, error: 'conflict' })
      return
    }
    const parsed = parseSyncData(body.data)
    if (parsed === null) {
      send(res, 422, { ok: false, error: 'invalid' })
      return
    }
    const doc = parsed as unknown as MatrizDocument
    assertFrontAccepts(doc)
    state.data = doc
    state.revision += 1
    state.puts += 1
    send(res, 200, { ok: true, revision: state.revision, checksum: 'x' })
  }
  const server: Server = createServer((req, res) => {
    if (req.headers['x-api-key'] !== API_KEY) {
      send(res, 401, { ok: false, error: 'unauthorized' })
    } else if (req.method === 'GET') {
      send(res, 200, { ok: true, revision: state.revision, checksum: 'x', data: state.data })
    } else {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => {
        chunks.push(c)
      })
      req.on('end', () => {
        handlePut(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { baseRevision: number; data: unknown }, res)
      })
    }
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}/matriz`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      }),
  })
}

export function task(overrides: Partial<MatrizDocument['tasks'][number]> = {}): MatrizDocument['tasks'][number] {
  return {
    id: crypto.randomUUID(),
    title: 'Tarefa antiga',
    notes: null,
    quadrant: 'q1',
    status: 'open',
    position: 1000,
    date: null,
    delegated_to: null,
    delegation_context: null,
    expected_outcome: null,
    tags: [],
    source: 'web',
    context: 'work',
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    completed_at: null,
    deleted: false,
    device: 'pc empresa',
    source_note_id: null,
    ...overrides,
  }
}
