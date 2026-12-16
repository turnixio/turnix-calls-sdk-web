/**
 * Audio levels of everybody in the call with one AudioContext (browsers limit how
 * many you may open). Used for the "speaking" ring and the active speaker.
 */
export class LevelMeter {
  #ctx: AudioContext | null = null
  #sources = new Map<string, { track: MediaStreamTrack, node: MediaStreamAudioSourceNode, analyser: AnalyserNode }>()
  #data = new Float32Array(512)

  /** Starts (or updates) watching the audio track of `id`; `null` stops it. */
  set(id: string, track: MediaStreamTrack | null): void {
    const current = this.#sources.get(id)
    if (current?.track === track) return
    if (current) {
      current.node.disconnect()
      this.#sources.delete(id)
    }
    if (!track || track.readyState !== 'live') return
    const ctx = this.#context()
    if (!ctx) return
    try {
      const node = ctx.createMediaStreamSource(new MediaStream([track]))
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      node.connect(analyser)
      this.#sources.set(id, { track, node, analyser })
    } catch {
      // no audio for this one
    }
  }

  /** Current level 0..1 per id (muted = 0). */
  read(): Map<string, number> {
    const out = new Map<string, number>()
    if (this.#ctx?.state === 'suspended') void this.#ctx.resume()
    for (const [id, s] of this.#sources) {
      if (!s.track.enabled || s.track.readyState !== 'live') {
        out.set(id, 0)
        continue
      }
      s.analyser.getFloatTimeDomainData(this.#data)
      let sum = 0
      for (const v of this.#data) sum += v * v
      out.set(id, Math.min(1, Math.sqrt(sum / this.#data.length) * 4))
    }
    return out
  }

  close(): void {
    for (const s of this.#sources.values()) s.node.disconnect()
    this.#sources.clear()
    void this.#ctx?.close()
    this.#ctx = null
  }

  #context(): AudioContext | null {
    if (this.#ctx) return this.#ctx
    const Ctx = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    this.#ctx = Ctx ? new Ctx() : null
    return this.#ctx
  }
}
