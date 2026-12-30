/**
 * As ferramentas que o Claude enxerga. Cada chamada cria seu próprio
 * McpServer (transporte sem sessão - ver server.ts), então nada fica
 * guardado entre uma chamada e outra: toda leitura vem da API na hora.
 *
 * Limites dos campos = os do zod do front (src/domain/schema.ts). Gravar um
 * valor que o front recusaria quebraria o sync dos aparelhos.
 */
import { randomUUID } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { localDateOf } from '../../src/domain/time.ts'
import { MatrizApiError, type MatrizApi } from './matrizApi.ts'
import type { MatrizDocument } from './matrizApi.ts'
import * as ops from './operations.ts'
import * as views from './views.ts'

const place = z.enum(['q1', 'q2', 'q3', 'q4', 'caixa_de_entrada'])
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'use AAAA-MM-DD')
const taskId = z.uuid().describe('id da tarefa, como veio de listar_tarefas')
const noteId = z.uuid().describe('id da anotação, como veio de listar_anotacoes')
const title = z.string().trim().min(1).max(500)
const tag = z.string().trim().min(1).max(60)

const QUADRANT_HELP =
  'q1 = Fazer (urgente e importante), q2 = Agendar (importante, não urgente), ' +
  'q3 = Delegar (urgente, não importante), q4 = Eliminar (nem um nem outro), ' +
  'caixa_de_entrada = ainda não triada.'

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] }
}

function fail(error: unknown): CallToolResult {
  let text: string
  if (error instanceof views.OperationError) text = error.message
  else if (error instanceof MatrizApiError) {
    text =
      error.code === 'conflict' || error.code === 'busy'
        ? 'A matriz estava sendo gravada por outro aparelho ao mesmo tempo. Nada foi gravado; tente de novo.'
        : `A API da matriz não respondeu como esperado (${error.code}). Nada foi gravado.`
    console.error(`[matriz-mcp] ${error.message}`)
  } else {
    console.error('[matriz-mcp] erro inesperado:', error)
    text = 'Erro inesperado no servidor da matriz. Nada foi gravado.'
  }
  return { isError: true, content: [{ type: 'text', text }] }
}

export interface ToolDeps {
  readonly api: MatrizApi
  readonly device: string
  /** Relógio injetável para os testes. */
  readonly clock?: () => Date
}

export function buildServer(deps: ToolDeps): McpServer {
  const server = new McpServer(
    { name: 'matriz-eisenhower', version: '0.1.0' },
    {
      instructions:
        'Matriz de Eisenhower pessoal do Daniel: tarefas em quatro quadrantes, caixa de entrada e anotações de reunião. ' +
        QUADRANT_HELP +
        ' Use os ids devolvidos pelas listagens. Sem "onde", uma tarefa nova vai para a caixa de entrada. ' +
        'Datas são dias locais AAAA-MM-DD (fuso de São Paulo).',
    },
  )

  const context = (): ops.Context => {
    const now = (deps.clock ?? (() => new Date()))().toISOString()
    return { now, today: localDateOf(now), device: deps.device, newId: randomUUID }
  }
  const read = async (fn: (doc: MatrizDocument, today: string) => unknown): Promise<CallToolResult> => {
    try {
      const { data } = await deps.api.read()
      return ok(fn(data, context().today))
    } catch (error) {
      return fail(error)
    }
  }
  const write = async (fn: (doc: MatrizDocument, ctx: ops.Context) => unknown): Promise<CallToolResult> => {
    try {
      return ok(await deps.api.write((doc) => fn(doc, context())))
    } catch (error) {
      return fail(error)
    }
  }
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

  server.registerTool(
    'resumo_da_matriz',
    {
      title: 'Resumo da matriz',
      description: 'Visão geral: tarefas abertas de cada quadrante, caixa de entrada e o que pede atenção hoje (agendadas para hoje ou atrasadas, cobranças vencidas).',
      inputSchema: {},
      annotations: readOnly,
    },
    () => read((doc, today) => views.summary(doc, today)),
  )

  server.registerTool(
    'listar_tarefas',
    {
      title: 'Listar tarefas',
      description: `Lista tarefas com filtros, na ordem da tela. ${QUADRANT_HELP} Por padrão, só as abertas de todos os lugares.`,
      inputSchema: {
        onde: z.enum(['q1', 'q2', 'q3', 'q4', 'caixa_de_entrada', 'todas']).optional(),
        status: z.enum(['open', 'done', 'archived', 'todas']).optional().describe('open (padrão), done = concluídas, archived = arquivadas'),
        texto: z.string().max(200).optional().describe('procura no título, nas notas e em "para quem", sem diferenciar acentos'),
        tag: z.string().max(60).optional(),
        limite: z.number().int().min(1).max(200).optional().describe('padrão 50'),
      },
      annotations: readOnly,
    },
    (input) => read((doc, today) => views.listTasks(doc, input, today)),
  )

  server.registerTool(
    'criar_tarefa',
    {
      title: 'Criar tarefa',
      description: `Cria uma tarefa. "#tag" no título vira tag. ${QUADRANT_HELP} Sem "onde", vai para a caixa de entrada para o Daniel triar.`,
      inputSchema: {
        titulo: title,
        onde: place.optional(),
        data: localDate.optional().describe('prazo (q1), agendada para (q2) ou cobrar em (q3)'),
        notas: z.string().max(10_000).optional(),
        para_quem: z.string().trim().min(1).max(200).optional().describe('pessoa a quem foi delegada (q3)'),
        contexto: z.enum(['work', 'personal']).optional().describe('work (padrão) ou personal'),
      },
      annotations: writes,
    },
    (input) => write((doc, ctx) => ops.addTask(doc, input, ctx)),
  )

  server.registerTool(
    'mover_tarefa',
    {
      title: 'Mover tarefa',
      description: `Move a tarefa para outro quadrante ou de volta para a caixa de entrada (vai para o fim da lista). Uma tarefa concluída ou arquivada volta a ficar aberta no destino. ${QUADRANT_HELP}`,
      inputSchema: { id: taskId, para: place },
      annotations: writes,
    },
    ({ id, para }) => write((doc, ctx) => ops.moveTaskTo(doc, id, para, ctx)),
  )

  server.registerTool(
    'concluir_tarefa',
    {
      title: 'Concluir tarefa',
      description: 'Marca a tarefa como concluída.',
      inputSchema: { id: taskId },
      annotations: { ...writes, idempotentHint: true },
    },
    ({ id }) => write((doc, ctx) => ops.complete(doc, id, ctx)),
  )

  server.registerTool(
    'reabrir_tarefa',
    {
      title: 'Reabrir tarefa',
      description: 'Desfaz a conclusão (ou o arquivamento): a tarefa volta a ficar aberta no mesmo quadrante.',
      inputSchema: { id: taskId },
      annotations: { ...writes, idempotentHint: true },
    },
    ({ id }) => write((doc, ctx) => ops.reopen(doc, id, ctx)),
  )

  server.registerTool(
    'editar_tarefa',
    {
      title: 'Editar tarefa',
      description: 'Muda campos da tarefa. Só os campos informados mudam; null limpa o campo. tags substitui a lista inteira.',
      inputSchema: {
        id: taskId,
        titulo: title.optional(),
        notas: z.string().max(10_000).nullable().optional(),
        data: localDate.nullable().optional(),
        para_quem: z.string().trim().max(200).nullable().optional(),
        contexto_delegacao: z.string().max(2000).nullable().optional(),
        resultado_esperado: z.string().max(2000).nullable().optional(),
        tags: z.array(tag).max(30).optional(),
        favorita: z.boolean().optional(),
      },
      annotations: writes,
    },
    ({ id, ...edits }) => write((doc, ctx) => ops.editTask(doc, id, edits, ctx)),
  )

  server.registerTool(
    'listar_anotacoes',
    {
      title: 'Listar anotações',
      description: 'Lista anotações (registros de reunião e conversa), da mais nova para a mais antiga, com um trecho de cada. Use ler_anotacao para o texto inteiro.',
      inputSchema: {
        texto: z.string().max(200).optional().describe('procura no título e no texto'),
        tag: z.string().max(60).optional(),
        desde: localDate.optional().describe('só as criadas a partir deste dia'),
        limite: z.number().int().min(1).max(100).optional().describe('padrão 20'),
      },
      annotations: readOnly,
    },
    (input) => read((doc) => views.listNotes(doc, input)),
  )

  server.registerTool(
    'ler_anotacao',
    {
      title: 'Ler anotação',
      description: 'Devolve o texto inteiro de uma anotação.',
      inputSchema: { id: noteId },
      annotations: readOnly,
    },
    ({ id }) => read((doc) => views.readNote(doc, id)),
  )

  server.registerTool(
    'criar_anotacao',
    {
      title: 'Criar anotação',
      description: 'Cria uma anotação. "#tag" no texto vira tag (o texto fica como está). Linhas "- [ ] ..." viram itens de ação que o Daniel pode mandar para a matriz no app.',
      inputSchema: {
        corpo: z.string().min(1).max(50_000),
        titulo: z.string().trim().min(1).max(200).optional(),
      },
      annotations: writes,
    },
    (input) => write((doc, ctx) => ops.addNote(doc, input, ctx)),
  )

  server.registerTool(
    'editar_anotacao',
    {
      title: 'Editar anotação',
      description: 'Acrescenta texto no fim (acrescentar, o jeito seguro) ou troca o texto inteiro (corpo). titulo null tira o título.',
      inputSchema: {
        id: noteId,
        titulo: z.string().trim().max(200).nullable().optional(),
        acrescentar: z.string().min(1).max(50_000).optional(),
        corpo: z.string().min(1).max(50_000).optional(),
      },
      annotations: writes,
    },
    ({ id, ...edits }) => write((doc, ctx) => ops.changeNote(doc, id, edits, ctx)),
  )

  return server
}
