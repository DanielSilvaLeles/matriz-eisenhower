/**
 * Freio contra chute da frase: no máximo 5 erros a cada 15 minutos (para o
 * servidor inteiro - é um usuário só). Passou disso, a tela recusa até a
 * janela vencer, mesmo com a frase certa.
 */
export class FailureLimiter {
  readonly #failures: number[] = []
  readonly #max: number
  readonly #windowMs: number
  constructor(max = 5, windowMs = 15 * 60 * 1000) {
    this.#max = max
    this.#windowMs = windowMs
  }
  #prune(now: number): void {
    while (this.#failures.length > 0 && (this.#failures[0] ?? 0) <= now - this.#windowMs) this.#failures.shift()
  }
  isLocked(now = Date.now()): boolean {
    this.#prune(now)
    return this.#failures.length >= this.#max
  }
  recordFailure(now = Date.now()): void {
    this.#prune(now)
    this.#failures.push(now)
  }
}
