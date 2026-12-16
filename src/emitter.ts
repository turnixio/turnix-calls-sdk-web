// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EventMap = Record<string, (...args: any[]) => void>

/** Tiny typed event emitter. `on` returns an unsubscribe function. */
export class Emitter<Events extends EventMap> {
  #handlers = new Map<keyof Events, Set<Events[keyof Events]>>()

  on<K extends keyof Events>(event: K, handler: Events[K]): () => void {
    let set = this.#handlers.get(event)
    if (!set) {
      set = new Set()
      this.#handlers.set(event, set)
    }
    set.add(handler)
    return () => this.off(event, handler)
  }

  off<K extends keyof Events>(event: K, handler: Events[K]): void {
    this.#handlers.get(event)?.delete(handler)
  }

  protected emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): void {
    for (const handler of this.#handlers.get(event) ?? []) {
      try {
        handler(...args)
      } catch (err) {
        // A failing app handler must not break the call.
        console.error(`[turnix] "${String(event)}" handler threw`, err)
      }
    }
  }

  protected removeAllListeners(): void {
    this.#handlers.clear()
  }
}
