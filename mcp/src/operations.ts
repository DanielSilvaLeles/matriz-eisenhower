/**
 * Escrita: o que cada ferramenta muda no documento da matriz. Toda regra
 * vem das funções puras de `src/domain` (as mesmas do app) - aqui só se
 * escolhe qual chamar. Nada de rede: `tools.ts` lê e grava pela API; estas
 * funções só alteram o documento em memória.
 */
import { extractTags } from '../../src/domain/capture.ts'
import { createNote, editNote } from '../../src/domain/note.ts'
import { positionBetween } from '../../src/domain/position.ts'
import type { QuadrantId } from '../../src/domain/quadrant.ts'
import type { Task } from '../../src/domain/schema.ts'
import { completeTask, createTask, moveTask, reopenTask } from '../../src/domain/task.ts'
import { editTaskFields, restoreTask, type TaskFieldEdits } from '../../src/domain/taskLifecycle.ts'
import type { MatrizDocument } from './matrizApi.ts'
import { OperationError, noteView, taskView, toQuadrant, type NoteView, type Place, type TaskView } from './views.ts'

export { OperationError } from './views.ts'

/** Instante, ids e aparelho de UMA mudança - injetados para o teste fixar. */
export interface Context {
  readonly now: string
  readonly today: string
  readonly device: string
  readonly newId: () => string
}

function findTask(doc: MatrizDocument, id: string): { task: Task; index: number } {
  const index = doc.tasks.findIndex((task) => task.id === id && !task.deleted)
  const task = doc.tasks[index]
  if (task === undefined) throw new OperationError(`Tarefa ${id} não encontrada (ou foi excluída).`)
  return { task, index }
}

/** Mesma regra de `lastPosition` em src/db/tasksRepo.ts: maior posição entre as ABERTAS do destino. */
function endPosition(doc: MatrizDocument, quadrant: QuadrantId | null): number {
  const last = doc.tasks
    .filter((task) => task.status === 'open' && task.quadrant === quadrant)
    .reduce<number | null>((max, task) => (max === null || task.position > max ? task.position : max), null)
  return positionBetween(last, null)
}

/** Mesma regra de `ensurePersonInTx` (src/db/peopleRepo.ts): "Para quem?" alimenta o autocomplete. */
function ensurePerson(doc: MatrizDocument, name: string | null | undefined, ctx: Context): void {
  const trimmed = name?.trim() ?? ''
  if (trimmed === '') return
  if (doc.people.some((person) => person.name.toLowerCase() === trimmed.toLowerCase())) return
  doc.people.push({ id: ctx.newId(), name: trimmed, updated_at: ctx.now })
}

export interface NewTaskFields {
  readonly titulo: string
  readonly onde?: Place | undefined
  readonly data?: string | undefined
  readonly notas?: string | undefined
  readonly para_quem?: string | undefined
  readonly contexto?: Task['context'] | undefined
}

/**
 * Como a caixa de entrada do app: `#tag` no título vira tag (sai do texto).
 * Sem `onde`, cai na caixa de entrada - o Daniel tria depois, no app.
 */
export function addTask(doc: MatrizDocument, input: NewTaskFields, ctx: Context): TaskView {
  const { title, tags } = extractTags(input.titulo)
  if (title === '') throw new OperationError('O título ficou vazio depois de tirar as #tags.')
  const quadrant = toQuadrant(input.onde ?? 'caixa_de_entrada')
  const { task, event } = createTask(
    {
      id: ctx.newId(),
      eventId: ctx.newId(),
      title,
      quadrant,
      position: endPosition(doc, quadrant),
      device: ctx.device,
      source: 'web',
      context: input.contexto ?? 'work',
      tags,
    },
    ctx.now,
  )
  const edits: TaskFieldEdits = {
    ...(input.data === undefined ? {} : { date: input.data }),
    ...(input.notas === undefined ? {} : { notes: input.notas }),
    ...(input.para_quem === undefined ? {} : { delegated_to: input.para_quem.trim() }),
  }
  const final = Object.keys(edits).length === 0 ? task : editTaskFields(task, edits, ctx.device, ctx.now)
  doc.tasks.push(final)
  doc.task_events.push(event)
  ensurePerson(doc, input.para_quem, ctx)
  return taskView(final, ctx.today)
}

/** Troca de lugar; vai para o FIM do destino (mesma regra do arrastar e do menu "Mover para"). */
export function moveTaskTo(doc: MatrizDocument, id: string, place: Place, ctx: Context): TaskView {
  const { task, index } = findTask(doc, id)
  const to = toQuadrant(place)
  if (task.status === 'open' && task.quadrant === to) return taskView(task, ctx.today)
  const position = endPosition(doc, to)
  const params = { eventId: ctx.newId(), device: ctx.device }
  const result = task.status === 'open' ? moveTask(task, to, position, params, ctx.now) : restoreTask(task, to, position, params, ctx.now)
  doc.tasks[index] = result.task
  doc.task_events.push(result.event)
  return taskView(result.task, ctx.today)
}

export function complete(doc: MatrizDocument, id: string, ctx: Context): TaskView {
  const { task, index } = findTask(doc, id)
  if (task.status === 'done') return taskView(task, ctx.today)
  if (task.status !== 'open') throw new OperationError(`A tarefa está "${task.status}"; só uma aberta pode ser concluída.`)
  const result = completeTask(task, { eventId: ctx.newId(), device: ctx.device }, ctx.now)
  doc.tasks[index] = result.task
  doc.task_events.push(result.event)
  return taskView(result.task, ctx.today)
}

export function reopen(doc: MatrizDocument, id: string, ctx: Context): TaskView {
  const { task, index } = findTask(doc, id)
  if (task.status === 'open') return taskView(task, ctx.today)
  const params = { eventId: ctx.newId(), device: ctx.device }
  // Concluída volta para o mesmo quadrante; arquivada (Q4) volta pela regra do histórico.
  const result =
    task.status === 'done'
      ? reopenTask(task, params, ctx.now)
      : restoreTask(task, task.quadrant, endPosition(doc, task.quadrant), params, ctx.now)
  doc.tasks[index] = result.task
  doc.task_events.push(result.event)
  return taskView(result.task, ctx.today)
}

export interface TaskEditsInput {
  readonly titulo?: string | undefined
  readonly notas?: string | null | undefined
  readonly data?: string | null | undefined
  readonly para_quem?: string | null | undefined
  readonly contexto_delegacao?: string | null | undefined
  readonly resultado_esperado?: string | null | undefined
  readonly tags?: readonly string[] | undefined
  readonly favorita?: boolean | undefined
}

export function editTask(doc: MatrizDocument, id: string, input: TaskEditsInput, ctx: Context): TaskView {
  const { task, index } = findTask(doc, id)
  const edits: TaskFieldEdits = {
    ...(input.titulo === undefined ? {} : { title: input.titulo }),
    ...(input.notas === undefined ? {} : { notes: input.notas }),
    ...(input.data === undefined ? {} : { date: input.data }),
    ...(input.para_quem === undefined ? {} : { delegated_to: input.para_quem === null ? null : input.para_quem.trim() || null }),
    ...(input.contexto_delegacao === undefined ? {} : { delegation_context: input.contexto_delegacao }),
    ...(input.resultado_esperado === undefined ? {} : { expected_outcome: input.resultado_esperado }),
    ...(input.tags === undefined ? {} : { tags: [...new Set(input.tags.map((t) => t.replace(/^#/u, '').trim().toLowerCase()).filter((t) => t !== ''))] }),
    ...(input.favorita === undefined ? {} : { favorite: input.favorita }),
  }
  if (Object.keys(edits).length === 0) throw new OperationError('Nada para mudar: informe pelo menos um campo.')
  const updated = editTaskFields(task, edits, ctx.device, ctx.now)
  doc.tasks[index] = updated
  ensurePerson(doc, input.para_quem, ctx)
  return taskView(updated, ctx.today)
}

export function addNote(doc: MatrizDocument, input: { corpo: string; titulo?: string | undefined }, ctx: Context): NoteView {
  const note = createNote({ id: ctx.newId(), body: input.corpo, title: input.titulo ?? null, device: ctx.device }, ctx.now)
  doc.notes.push(note)
  return noteView(note, true)
}

/**
 * `acrescentar` cola o texto no fim (o jeito seguro: o registro da reunião
 * nunca perde nada). `corpo` substitui o texto inteiro - só quando pedido.
 */
export function changeNote(
  doc: MatrizDocument,
  id: string,
  input: { titulo?: string | null | undefined; corpo?: string | undefined; acrescentar?: string | undefined },
  ctx: Context,
): NoteView {
  const index = doc.notes.findIndex((n) => n.id === id && !n.deleted)
  const note = doc.notes[index]
  if (note === undefined) throw new OperationError(`Anotação ${id} não encontrada (ou está na lixeira).`)
  if (input.corpo !== undefined && input.acrescentar !== undefined) {
    throw new OperationError('Use "corpo" (substituir tudo) ou "acrescentar" (no fim), não os dois.')
  }
  let body: string | undefined = input.corpo
  if (input.acrescentar !== undefined) {
    const separator = note.body === '' || note.body.endsWith('\n') ? '' : '\n'
    body = `${note.body}${separator}${input.acrescentar}`
  }
  if (body !== undefined && body.trim() === '') throw new OperationError('O texto da anotação não pode ficar vazio.')
  if (body !== undefined && body.length > 50_000) throw new OperationError('A anotação passaria de 50.000 caracteres.')
  const title = input.titulo === undefined ? undefined : input.titulo === null ? null : input.titulo.trim() || null
  if (body === undefined && title === undefined) throw new OperationError('Nada para mudar: informe titulo, corpo ou acrescentar.')
  const updated = editNote(note, { ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) }, ctx.device, ctx.now)
  doc.notes[index] = updated
  return noteView(updated, true)
}
