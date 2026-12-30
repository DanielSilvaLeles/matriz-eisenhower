import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as ops from '../src/operations.ts'
import * as views from '../src/views.ts'
import { emptyDoc, task } from './helpers.ts'

let n = 0
const ctx: ops.Context = {
  now: '2026-12-30T12:00:00.000Z',
  today: '2026-12-30',
  device: 'Claude',
  newId: () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`,
}

describe('operações da matriz', () => {
  it('cria na caixa de entrada por padrão, tirando #tags do título', () => {
    const doc = emptyDoc()
    const view = ops.addTask(doc, { titulo: 'Ligar pro fornecedor #drogatel' }, ctx)
    assert.equal(view.onde, 'Caixa de entrada')
    assert.equal(doc.tasks.at(0)?.title, 'Ligar pro fornecedor')
    assert.deepEqual(doc.tasks.at(0)?.tags, ['drogatel'])
    assert.equal(doc.tasks.at(0)?.quadrant, null)
    assert.equal(doc.tasks.at(0)?.device, 'Claude')
    assert.equal(doc.task_events.at(0)?.type, 'created')
  })

  it('cria no fim do quadrante e registra a pessoa de "para quem"', () => {
    const doc = emptyDoc()
    doc.tasks.push(task({ quadrant: 'q3', position: 5000 }))
    ops.addTask(doc, { titulo: 'Cobrar ata', onde: 'q3', data: '2027-01-05', para_quem: 'Luis' }, ctx)
    assert.equal(doc.tasks.at(1)?.position, 6000)
    assert.equal(doc.tasks.at(1)?.date, '2027-01-05')
    assert.equal(doc.tasks.at(1)?.delegated_to, 'Luis')
    assert.deepEqual(doc.people.map((p) => p.name), ['Luis'])
    ops.addTask(doc, { titulo: 'Outra', onde: 'q3', para_quem: 'luis' }, ctx)
    assert.equal(doc.people.length, 1)
  })

  it('move para o fim do destino com evento "moved", sem tocar nas outras', () => {
    const doc = emptyDoc()
    const a = task({ quadrant: 'q1' })
    const b = task({ quadrant: 'q2', position: 2000 })
    doc.tasks.push(a, b)
    const before = structuredClone(b)
    ops.moveTaskTo(doc, a.id, 'q2', ctx)
    assert.equal(doc.tasks.at(0)?.quadrant, 'q2')
    assert.equal(doc.tasks.at(0)?.position, 3000)
    assert.equal(doc.tasks.at(0)?.updated_at, ctx.now)
    assert.deepEqual(doc.tasks[1], before)
    assert.equal(doc.task_events.at(-1)?.type, 'moved')
  })

  it('conclui e reabre', () => {
    const doc = emptyDoc()
    const a = task()
    doc.tasks.push(a)
    ops.complete(doc, a.id, ctx)
    assert.equal(doc.tasks.at(0)?.status, 'done')
    assert.equal(doc.tasks.at(0)?.completed_at, ctx.now)
    ops.reopen(doc, a.id, ctx)
    assert.equal(doc.tasks.at(0)?.status, 'open')
    assert.deepEqual(doc.task_events.map((e) => e.type), ['completed', 'reopened'])
  })

  it('edita só o que veio, e favorita=false fica gravado como false', () => {
    const doc = emptyDoc()
    const a = task({ notes: 'manter' })
    doc.tasks.push(a)
    ops.editTask(doc, a.id, { data: '2027-01-10', favorita: false, tags: ['#Fornecedor', 'fornecedor'] }, ctx)
    assert.equal(doc.tasks.at(0)?.notes, 'manter')
    assert.equal(doc.tasks.at(0)?.date, '2027-01-10')
    assert.equal(doc.tasks.at(0)?.favorite, false)
    assert.deepEqual(doc.tasks.at(0)?.tags, ['fornecedor'])
    assert.throws(() => ops.editTask(doc, a.id, {}, ctx), ops.OperationError)
  })

  it('não acha tarefa excluída (tombstone)', () => {
    const doc = emptyDoc()
    const a = task({ deleted: true })
    doc.tasks.push(a)
    assert.throws(() => ops.complete(doc, a.id, ctx), /não encontrada/u)
    assert.equal(views.listTasks(doc, {}, ctx.today).total, 0)
  })

  it('lista na ordem da tela e filtra sem diferenciar acentos', () => {
    const doc = emptyDoc()
    doc.tasks.push(
      task({ title: 'Reunião Drogatel', quadrant: 'q2', position: 2000 }),
      task({ title: 'Urgente', quadrant: 'q1', position: 9000 }),
      task({ title: 'reuniao marketplace', quadrant: 'q2', position: 1000 }),
    )
    const all = views.listTasks(doc, {}, ctx.today)
    assert.deepEqual(all.tarefas.map((t) => t.titulo), ['Urgente', 'reuniao marketplace', 'Reunião Drogatel'])
    const found = views.listTasks(doc, { texto: 'REUNIAO' }, ctx.today)
    assert.equal(found.total, 2)
  })

  it('resumo marca agendada para hoje e cobrança vencida', () => {
    const doc = emptyDoc()
    doc.tasks.push(task({ title: 'Hoje', quadrant: 'q2', date: '2026-12-30' }), task({ title: 'Cobrar', quadrant: 'q3', date: '2026-12-20' }))
    const s = views.summary(doc, ctx.today)
    assert.deepEqual(s.pedem_atencao_hoje.map((t) => t.selo), ['hoje', 'cobrar-hoje'])
  })

  it('anotação: cria com tags, acrescenta no fim sem perder texto, lê inteira', () => {
    const doc = emptyDoc()
    const created = ops.addNote(doc, { corpo: 'Tríade #marketplace\n- [ ] mandar ata' }, ctx)
    assert.deepEqual(doc.notes.at(0)?.tags, ['marketplace'])
    ops.changeNote(doc, created.id, { acrescentar: '- [ ] revisar SLA #logistica' }, ctx)
    const full = views.readNote(doc, created.id)
    assert.equal(full.corpo, 'Tríade #marketplace\n- [ ] mandar ata\n- [ ] revisar SLA #logistica')
    assert.deepEqual(doc.notes.at(0)?.tags, ['marketplace', 'logistica'])
    assert.equal(doc.notes.at(0)?.created_at, ctx.now)
    assert.throws(() => ops.changeNote(doc, created.id, { corpo: 'x', acrescentar: 'y' }, ctx), ops.OperationError)
  })
})
