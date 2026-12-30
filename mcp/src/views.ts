/**
 * Leitura: o que as ferramentas devolvem ao Claude. Nomes em português e
 * só os campos preenchidos, para a resposta caber pequena no contexto.
 * A ordem das tarefas é a da tela (`sortTasksForQuadrant`, a mesma do app).
 */
import { dateBadgeFor } from '../../src/domain/dateStatus.ts'
import { noteMatchesQuery } from '../../src/domain/noteSearch.ts'
import { quadrantMeta, type QuadrantId } from '../../src/domain/quadrant.ts'
import type { Note, Task } from '../../src/domain/schema.ts'
import { sortTasksForQuadrant } from '../../src/domain/taskLifecycle.ts'
import { localDateOf } from '../../src/domain/time.ts'
import type { MatrizDocument } from './matrizApi.ts'

export type Place = QuadrantId | 'caixa_de_entrada'

export class OperationError extends Error {}

export function toQuadrant(place: Place): QuadrantId | null {
  return place === 'caixa_de_entrada' ? null : place
}

export function placeLabel(quadrant: QuadrantId | null): string {
  if (quadrant === null) return 'Caixa de entrada'
  const meta = quadrantMeta(quadrant)
  return `${meta.verb} (${quadrant})`
}

export interface TaskView {
  readonly id: string
  readonly titulo: string
  readonly onde: string
  readonly status: Task['status']
  readonly data?: string
  readonly selo?: string
  readonly para_quem?: string
  readonly contexto_delegacao?: string
  readonly resultado_esperado?: string
  readonly notas?: string
  readonly tags?: readonly string[]
  readonly favorita?: true
  readonly contexto: Task['context']
  readonly criada_em: string
  readonly concluida_em?: string
}

export function taskView(task: Task, today: string): TaskView {
  const badge = task.quadrant === null ? null : dateBadgeFor(task.quadrant, task.date, today)
  return {
    id: task.id,
    titulo: task.title,
    onde: placeLabel(task.quadrant),
    status: task.status,
    ...(task.date === null ? {} : { data: task.date }),
    ...(badge === null || task.status !== 'open' ? {} : { selo: badge }),
    ...(task.delegated_to === null ? {} : { para_quem: task.delegated_to }),
    ...(task.delegation_context === null ? {} : { contexto_delegacao: task.delegation_context }),
    ...(task.expected_outcome === null ? {} : { resultado_esperado: task.expected_outcome }),
    ...(task.notes === null || task.notes === '' ? {} : { notas: task.notes }),
    ...(task.tags.length === 0 ? {} : { tags: task.tags }),
    ...(task.favorite === true ? { favorita: true as const } : {}),
    contexto: task.context,
    criada_em: task.created_at,
    ...(task.completed_at === null ? {} : { concluida_em: task.completed_at }),
  }
}

export function liveTasks(doc: MatrizDocument): Task[] {
  return doc.tasks.filter((task) => !task.deleted)
}

// ---------------------------------------------------------------- leitura

export interface ListTasksInput {
  readonly onde?: Place | 'todas' | undefined
  readonly status?: Task['status'] | 'todas' | undefined
  readonly texto?: string | undefined
  readonly tag?: string | undefined
  readonly limite?: number | undefined
}

const PLACES: readonly (QuadrantId | null)[] = ['q1', 'q2', 'q3', 'q4', null]

function normalize(text: string): string {
  return text.normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase()
}

/** Na ordem da tela: q1→q4 e caixa de entrada, cada um na ordem do quadrante. */
export function listTasks(doc: MatrizDocument, input: ListTasksInput, today: string): { total: number; tarefas: TaskView[] } {
  const status = input.status ?? 'open'
  const where = input.onde ?? 'todas'
  const query = input.texto === undefined ? '' : normalize(input.texto.trim())
  const tag = input.tag?.replace(/^#/u, '').toLowerCase()

  const matching = liveTasks(doc).filter((task) => {
    if (status !== 'todas' && task.status !== status) return false
    if (where !== 'todas' && task.quadrant !== toQuadrant(where)) return false
    if (tag !== undefined && tag !== '' && !task.tags.includes(tag)) return false
    if (query !== '') {
      const haystack = normalize([task.title, task.notes ?? '', task.delegated_to ?? ''].join('\n'))
      if (!haystack.includes(query)) return false
    }
    return true
  })

  const ordered: Task[] = []
  for (const place of PLACES) {
    const inPlace = matching.filter((task) => task.quadrant === place)
    ordered.push(...(place === null ? inPlace.toSorted((a, b) => a.position - b.position) : sortTasksForQuadrant(inPlace, place)))
  }
  if (status === 'done' || status === 'archived' || status === 'todas') {
    // Histórico: o mais recente primeiro faz mais sentido do que a posição.
    ordered.sort((a, b) => (b.completed_at ?? b.updated_at).localeCompare(a.completed_at ?? a.updated_at))
  }
  const limit = input.limite ?? 50
  return { total: ordered.length, tarefas: ordered.slice(0, limit).map((task) => taskView(task, today)) }
}

export function summary(doc: MatrizDocument, today: string) {
  const open = liveTasks(doc).filter((task) => task.status === 'open')
  const quadrantes = (['q1', 'q2', 'q3', 'q4'] as const).map((q) => {
    const tasks = sortTasksForQuadrant(
      open.filter((task) => task.quadrant === q),
      q,
    )
    return { onde: placeLabel(q), abertas: tasks.length, tarefas: tasks.map((task) => `${task.title}${task.date === null ? '' : ` (${task.date})`}`) }
  })
  const inbox = open.filter((task) => task.quadrant === null)
  const needsAttention = open
    .filter((task) => task.quadrant !== null && dateBadgeFor(task.quadrant, task.date, today) !== null)
    .map((task) => taskView(task, today))
  const doneToday = liveTasks(doc).filter((task) => task.status === 'done' && task.completed_at !== null && localDateOf(task.completed_at) === today)
  return {
    hoje: today,
    quadrantes,
    caixa_de_entrada: { itens: inbox.length, tarefas: inbox.map((task) => task.title) },
    pedem_atencao_hoje: needsAttention,
    concluidas_hoje: doneToday.length,
    limite_por_quadrante: 'A matriz avisa acima de 10 abertas por quadrante.',
  }
}

export interface NoteView {
  readonly id: string
  readonly titulo: string
  readonly tags?: readonly string[]
  readonly favorita?: true
  readonly criada_em: string
  readonly editada_em: string
  readonly trecho?: string
  readonly corpo?: string
}

/** Sem título gravado, a primeira linha serve de título (como a lista do app faz). */
function noteTitle(note: Note): string {
  if (note.title !== null) return note.title
  const first = note.body.split(/\r?\n/u).find((line) => line.trim() !== '')
  return (first ?? '(vazia)').trim().slice(0, 120)
}

export function noteView(note: Note, withBody: boolean): NoteView {
  return {
    id: note.id,
    titulo: noteTitle(note),
    ...(note.tags.length === 0 ? {} : { tags: note.tags }),
    ...(note.favorite === true ? { favorita: true as const } : {}),
    criada_em: note.created_at,
    editada_em: note.updated_at,
    ...(withBody ? { corpo: note.body } : { trecho: note.body.slice(0, 280) }),
  }
}

export interface ListNotesInput {
  readonly texto?: string | undefined
  readonly tag?: string | undefined
  readonly desde?: string | undefined
  readonly limite?: number | undefined
}

export function listNotes(doc: MatrizDocument, input: ListNotesInput): { total: number; anotacoes: NoteView[] } {
  const tag = input.tag?.replace(/^#/u, '').toLowerCase()
  const notes = doc.notes
    .filter((note) => !note.deleted)
    .filter((note) => tag === undefined || tag === '' || note.tags.includes(tag))
    .filter((note) => input.desde === undefined || note.created_at.slice(0, 10) >= input.desde)
    .filter((note) => noteMatchesQuery(note, input.texto ?? ''))
    .toSorted((a, b) => b.created_at.localeCompare(a.created_at))
  const limit = input.limite ?? 20
  return { total: notes.length, anotacoes: notes.slice(0, limit).map((note) => noteView(note, false)) }
}

export function readNote(doc: MatrizDocument, id: string): NoteView {
  const note = doc.notes.find((n) => n.id === id && !n.deleted)
  if (note === undefined) throw new OperationError(`Anotação ${id} não encontrada (ou está na lixeira).`)
  return noteView(note, true)
}
