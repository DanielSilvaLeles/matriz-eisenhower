/**
 * Ponto de entrada: confere a configuração e sobe o servidor. Encerra limpo
 * no SIGTERM (`docker stop`/deploy).
 */
import { createServer } from 'node:http'
import { loadConfig } from './config.ts'
import { createHandler } from './http.ts'
import { createMatrizApi } from './matrizApi.ts'

const config = loadConfig()
const api = createMatrizApi(config.apiUrl, config.apiKey)
const handler = createHandler(config, api)

const server = createServer((req, res) => {
  void handler(req, res)
})
server.requestTimeout = 60_000

server.listen(config.port, config.host, () => {
  console.log(`[matriz-mcp] ouvindo em ${config.host}:${config.port} (público: ${config.publicUrl}/mcp)`)
})

function shutdown(signal: string): void {
  console.log(`[matriz-mcp] ${signal} recebido, encerrando`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 10_000).unref()
}
process.on('SIGTERM', () => {
  shutdown('SIGTERM')
})
process.on('SIGINT', () => {
  shutdown('SIGINT')
})
