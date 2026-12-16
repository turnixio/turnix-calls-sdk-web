import { Emitter } from './emitter.ts'
import type { ClientMessage, ServerMessage } from './protocol.ts'

type SignalingEvents = {
  message: (message: ServerMessage) => void
  close: (info: { code: number, reason: string }) => void
}

const CONNECT_TIMEOUT_MS = 10_000
/**
 * A connection can die without a word (Wi-Fi to mobile, a sleeping laptop). So we ask the
 * server for a sign of life; nothing from it until the next time means it is gone.
 */
const HEARTBEAT_MS = 15_000

/** One WebSocket to the signaling server, JSON in and out. */
export class SignalingClient extends Emitter<SignalingEvents> {
  readonly url: string
  #ws?: WebSocket
  #heartbeatMs: number
  #heartbeat?: ReturnType<typeof setInterval>
  #waitingForPong = false
  /** Ends `connect()` while it is still running. */
  #failConnect?: () => void

  constructor(url: string, heartbeatMs = HEARTBEAT_MS) {
    super()
    this.url = url
    this.#heartbeatMs = heartbeatMs
  }

  connect(timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url)
      this.#ws = ws
      const fail = () => reject(new Error(`Could not connect to ${this.url}`))
      const timer = setTimeout(() => this.#drop(1006, 'timed out'), timeoutMs)
      this.#failConnect = () => {
        clearTimeout(timer)
        fail()
      }
      ws.onopen = () => {
        clearTimeout(timer)
        this.#failConnect = undefined
        this.#heartbeat = setInterval(() => this.#beat(), this.#heartbeatMs)
        ;(this.#heartbeat as { unref?: () => void }).unref?.()
        resolve()
      }
      ws.onmessage = (event) => {
        this.#waitingForPong = false
        if (typeof event.data !== 'string') return
        let message: ServerMessage
        try {
          message = JSON.parse(event.data) as ServerMessage
        } catch {
          return
        }
        this.emit('message', message)
      }
      ws.onclose = (event) => {
        this.#drop(event.code, event.reason)
      }
    })
  }

  #beat() {
    if (this.#waitingForPong) return this.#drop(1006, 'no answer')
    this.#waitingForPong = this.send({ type: 'ping' })
  }

  /** False when the connection is not open (the message was not sent). */
  send(message: ClientMessage): boolean {
    if (this.#ws?.readyState !== WebSocket.OPEN) return false
    this.#ws.send(JSON.stringify(message))
    return true
  }

  close(): void {
    this.#drop(1000, 'closed by client')
  }

  #drop(code: number, reason: string) {
    const ws = this.#ws
    if (!ws) return
    this.#ws = undefined
    clearInterval(this.#heartbeat)
    ws.onopen = null
    ws.onclose = null
    ws.onmessage = null
    // 1000 tells the server that we left for good; a connection that timed out must not say that.
    ws.close(code === 1000 ? 1000 : 4000)
    if (this.#failConnect) this.#failConnect() // never connected: `connect()` fails instead
    else this.emit('close', { code, reason })
  }
}
