/**
 * Ponta a ponta, como o Claude faz: descobre os metadados, registra o
 * cliente (DCR), abre /authorize, troca o código por token (PKCE) e chama
 * as ferramentas em /mcp - contra a API de mentira de helpers.ts.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'
import { createHandler } from '../src/http.ts'
import { createMatrizApi } from '../src/matrizApi.ts'
import { API_KEY, startFakeApi, task, type FakeApi } from './helpers.ts'

const PASSWORD = 'frase-de-teste-bem-comprida'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

let fake: FakeApi
let server: Server
let base: string
let origin: string

before(async () => {
  fake = await startFakeApi()
  fake.data.tasks.push(task({ title: 'Revisar roadmap', quadrant: 'q2', date: '2026-12-30' }))
  server = createServer()
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // Como em produção: um host para vários servidores MCP, este em /matriz.
  base = `${origin}/matriz`
  const config = loadConfig({
    MCP_PUBLIC_URL: base,
    MATRIZ_API_URL: fake.url,
    MATRIZ_API_KEY: API_KEY,
    MCP_OWNER_PASSWORD: PASSWORD,
    MCP_TOKEN_SECRET: 's'.repeat(64),
  })
  const handler = createHandler(config, createMatrizApi(config.apiUrl, config.apiKey))
  server.on('request', (req, res) => {
    void handler(req, res)
  })
})

after(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve()
    })
  })
  await fake.close()
})

function form(path: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  })
}

async function connect(): Promise<{ access: string; refresh: string; clientId: string }> {
  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }),
  })
  assert.equal(reg.status, 201)
  const clientId = ((await reg.json()) as { client_id: string }).client_id
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const auth = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
  }
  const page = await fetch(`${base}/authorize?${new URLSearchParams(auth)}`)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Frase de acesso/u)
  assert.match(html, /action="\/matriz\/authorize"/u)

  const ok = await form('/authorize', { ...auth, password: PASSWORD })
  assert.equal(ok.status, 302)
  const location = new URL(ok.headers.get('location') ?? '')
  assert.equal(location.origin + location.pathname, REDIRECT)
  assert.equal(location.searchParams.get('state'), 'xyz')
  const code = location.searchParams.get('code') ?? ''

  const token = await form('/token', { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
  assert.equal(token.status, 200)
  const tokens = (await token.json()) as { access_token: string; refresh_token: string }

  const reuse = await form('/token', { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
  assert.equal(reuse.status, 400, 'código é de uso único')
  return { access: tokens.access_token, refresh: tokens.refresh_token, clientId }
}

let rpcId = 0
async function rpc(access: string, method: string, params: unknown = {}): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  assert.equal(res.status, 200)
  return (await res.json()) as Record<string, unknown>
}

async function callTool(access: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; value: unknown; text: string }> {
  const out = (await rpc(access, 'tools/call', { name, arguments: args })) as { result: { isError?: boolean; content: { text: string }[] } }
  const text = out.result.content[0]?.text ?? ''
  let value: unknown = null
  try {
    value = JSON.parse(text)
  } catch {
    value = null
  }
  return { ...(out.result.isError === undefined ? {} : { isError: out.result.isError }), value, text }
}

describe('servidor MCP da matriz', () => {
  it('sem token: 401 apontando para os metadados (é assim que o Claude descobre o OAuth)', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 401)
    const metadataUrl = `${origin}/.well-known/oauth-protected-resource/matriz/mcp`
    assert.equal(res.headers.get('www-authenticate'), `Bearer resource_metadata="${metadataUrl}"`)
    const meta = (await (await fetch(metadataUrl)).json()) as { resource: string; authorization_servers: string[] }
    assert.equal(meta.resource, `${base}/mcp`)
    assert.deepEqual(meta.authorization_servers, [base])
    // RFC 8414 com caminho: o caminho do emissor vai DEPOIS do .well-known.
    const as = (await (await fetch(`${origin}/.well-known/oauth-authorization-server/matriz`)).json()) as {
      issuer: string
      authorization_endpoint: string
      code_challenge_methods_supported: string[]
    }
    assert.equal(as.issuer, base)
    assert.equal(as.authorization_endpoint, `${base}/authorize`)
    assert.deepEqual(as.code_challenge_methods_supported, ['S256'])
    assert.equal((await fetch(`${origin}/.well-known/oauth-authorization-server`)).status, 404, 'a raiz do host não é deste servidor')
    assert.equal((await fetch(`${origin}/mcp`, { method: 'POST' })).status, 404, 'fora do caminho, nada responde')
  })

  it('recusa registrar retorno que não seja o do Claude', async () => {
    const res = await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) })
    assert.equal(res.status, 400)
  })

  it('frase errada não libera; token forjado não entra', async () => {
    const reg = (await (await fetch(`${base}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json()) as { client_id: string }
    const res = await form('/authorize', {
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      password: 'errada',
    })
    assert.equal(res.status, 401)
    const forged = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer abc.def' }, body: '{}' })
    assert.equal(forged.status, 401)
  })

  it('fluxo completo: conecta, lista ferramentas, lê, cria, move, conclui, anota', async () => {
    const { access, refresh, clientId } = await connect()

    const init = (await rpc(access, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } })) as {
      result: { serverInfo: { name: string } }
    }
    assert.equal(init.result.serverInfo.name, 'matriz-eisenhower')

    const tools = (await rpc(access, 'tools/list')) as { result: { tools: { name: string }[] } }
    assert.deepEqual(tools.result.tools.map((t) => t.name).toSorted(), [
      'concluir_tarefa',
      'criar_anotacao',
      'criar_tarefa',
      'editar_anotacao',
      'editar_tarefa',
      'ler_anotacao',
      'listar_anotacoes',
      'listar_tarefas',
      'mover_tarefa',
      'reabrir_tarefa',
      'resumo_da_matriz',
    ])

    const summary = await callTool(access, 'resumo_da_matriz', {})
    assert.match(summary.text, /Revisar roadmap/u)

    const created = await callTool(access, 'criar_tarefa', { titulo: 'Pauta da Tríade #marketplace', onde: 'q2', data: '2027-01-26' })
    assert.equal(created.isError, undefined, created.text)
    const id = (created.value as { id: string }).id
    assert.equal(fake.data.tasks.find((t) => t.id === id)?.device, 'Claude')

    const moved = await callTool(access, 'mover_tarefa', { id, para: 'q1' })
    assert.match(moved.text, /Fazer \(q1\)/u)

    // Outro aparelho grava no meio: o MCP relê e grava de novo.
    fake.conflictNext = true
    const done = await callTool(access, 'concluir_tarefa', { id })
    assert.equal(done.isError, undefined, done.text)
    assert.equal(fake.data.tasks.find((t) => t.id === id)?.status, 'done')

    const missing = await callTool(access, 'concluir_tarefa', { id: crypto.randomUUID() })
    assert.equal(missing.isError, true)

    const note = await callTool(access, 'criar_anotacao', { corpo: '1:1 com o Luis\n- [ ] revisar SLA #logistica' })
    const noteId = (note.value as { id: string }).id
    const appended = await callTool(access, 'editar_anotacao', { id: noteId, acrescentar: '- [ ] mandar ata' })
    assert.match((appended.value as { corpo: string }).corpo, /revisar SLA #logistica\n- \[ \] mandar ata$/u)
    const listed = await callTool(access, 'listar_anotacoes', { tag: 'logistica' })
    assert.equal((listed.value as { total: number }).total, 1)

    // Renovação silenciosa (o Claude faz sozinho quando o token de 1 h vence).
    const renewed = await form('/token', { grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId })
    assert.equal(renewed.status, 200)
  })

  it('entrada fora dos limites do app é recusada antes de gravar', async () => {
    const { access } = await connect()
    const putsBefore = fake.puts
    const res = await callTool(access, 'criar_tarefa', { titulo: 'x'.repeat(501) })
    assert.equal(res.isError, true)
    assert.equal(fake.puts, putsBefore)
  })
})
