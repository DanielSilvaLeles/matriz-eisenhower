/** Códigos já trocados por token - uso único enquanto o processo estiver no ar (ver o topo de signer.ts). */
export class UsedCodes {
  readonly #used = new Map<string, number>()
  consume(jti: string, expS: number, nowS = Math.floor(Date.now() / 1000)): boolean {
    for (const [key, exp] of this.#used) if (exp <= nowS) this.#used.delete(key)
    if (this.#used.has(jti)) return false
    this.#used.set(jti, expS)
    return true
  }
}
