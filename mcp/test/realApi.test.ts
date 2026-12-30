/**
 * Contra a API DE VERDADE (api/ + Postgres), quando MCP_E2E_API_URL e
 * MCP_E2E_API_KEY estão definidas (o CI sobe as duas; sem elas, pula).
 * Confere o que a API de mentira não confere: depois de cada escrita do
 * MCP, o checksum que a API calcula ao reler o banco bate com o checksum
 * que o FRONT calcularia sobre o mesmo documento - ou seja, os aparelhos
 * vão confirmar o sync normalmente depois que o Claude mexer na matriz.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import { computeChecksum } from '../../src/domain/checksum.ts'
import { localDateOf } from '../../src/domain/time.ts'
import { createMatrizApi } from '../src/matrizApi.ts'
import * as ops from '../src/operations.ts'

const url = process.env['MCP_E2E_API_URL'] ?? ''
const key = process.env['MCP_E2E_API_KEY'] ?? ''
const skip = url === '' || key === '' ? 'MCP_E2E_API_URL/MCP_E2E_API_KEY não definidas' : false

function ctx(): ops.Context {
  const now = new Date().toISOString()
  return { now, today: localDateOf(now), device: 'Claude', newId: randomUUID }
}

async function serverChecksum(): Promise<{ revision: number; checksum: string; front: string }> {
  const res = await fetch(`${url}/v1/state`, { headers: { 'X-Api-Key': key } })
  const body = (await res.json()) as { revision: number; checksum: string; data: Record<string, unknown[]> }
  const front = await computeChecksum({
    tasks: body.data['tasks'],
    taskEvents: body.data['task_events'],
    people: body.data['people'],
    notes: body.data['notes'],
  } as unknown as Parameters<typeof computeChecksum>[0])
  return { revision: body.revision, checksum: body.checksum, front }
}

describe('MCP contra a API real', { skip }, () => {
  it('cada escrita grava e o checksum do servidor bate com o do front', async () => {
    const api = createMatrizApi(url, key)
    const start = await serverChecksum()

    const task = await api.write((doc) => ops.addTask(doc, { titulo: 'Teste MCP #e2e', onde: 'q3', data: '2027-01-05', para_quem: 'Luís' }, ctx()))
    await api.write((doc) => ops.editTask(doc, task.id, { favorita: true, notas: 'com acento: ação' }, ctx()))
    await api.write((doc) => ops.moveTaskTo(doc, task.id, 'q2', ctx()))
    await api.write((doc) => ops.complete(doc, task.id, ctx()))
    const note = await api.write((doc) => ops.addNote(doc, { corpo: 'Reunião #e2e\n- [ ] item' }, ctx()))
    await api.write((doc) => ops.changeNote(doc, note.id, { acrescentar: 'mais uma linha', titulo: 'Título' }, ctx()))

    const end = await serverChecksum()
    assert.equal(end.revision, start.revision + 6)
    assert.equal(end.checksum, end.front)

    const { data } = await api.read()
    const saved = data.tasks.find((t) => t.id === task.id)
    assert.ok(saved !== undefined)
    assert.equal(saved.status, 'done')
    assert.equal(saved.favorite, true)
    assert.equal(saved.quadrant, 'q2')
    assert.ok(data.people.some((p) => p.name === 'Luís'))
  })
})
