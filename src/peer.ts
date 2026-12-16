import { Emitter } from './emitter.ts'
import type { SignalData } from './protocol.ts'
import { connectionPath, type ConnectionPath } from './stats.ts'

export type MediaAllowed = Record<'audio' | 'video', boolean>

export interface PeerLinkOptions {
  selfId: string
  remoteId: string
  rtcConfig: RTCConfiguration
  localStream: MediaStream | null
  /** What our role lets us send. */
  send: MediaAllowed
  /** What the other side's role lets them send; the rest is refused. */
  receive: MediaAllowed
  sendSignal: (data: SignalData) => void
  createPeerConnection: (config: RTCConfiguration) => RTCPeerConnection
  /** Make the first offer, whoever's turn it normally is. */
  offerFirst?: boolean
}

/** What ICE found on our side: why a connection works or not. */
export interface IceDiagnostics {
  /** Local candidates gathered, by type. relay = 0 means TURN gave us nothing. */
  candidates: { host: number, srflx: number, prflx: number, relay: number }
  /** STUN/TURN errors from the browser, e.g. 401 (credentials rejected), 701 (unreachable). */
  iceErrors: { code: number, url: string }[]
}

/** Outcome of connecting to one remote participant (sent for call tracking). */
export type ConnectionReport =
  | ({ state: 'connected', connectMs: number } & ConnectionPath & IceDiagnostics)
  | ({ state: 'failed', connectMs: number, reason: 'ice_failed' | 'timeout' } & IceDiagnostics)

/** Report a connection as failed when it is not up after this long (the browser may take much longer or never). */
const CONNECT_TIMEOUT_MS = 20_000
const MAX_ICE_ERRORS = 5
/** After a reconnect the impolite side repairs a broken connection; the polite one only steps in after this long. */
const POLITE_RECOVER_MS = 4000

/** Identifies the other side's RTCPeerConnection: every one has its own certificate. */
const fingerprint = (d: RTCSessionDescriptionInit | null | undefined) => /^a=fingerprint:(.+)$/m.exec(d?.sdp ?? '')?.[1]?.trim()

type PeerLinkEvents = {
  stream: (stream: MediaStream) => void
  connectionState: (state: RTCPeerConnectionState) => void
  /** After every transition to `connected` or `failed`. */
  report: (report: ConnectionReport) => void
  /** The other side has a new RTCPeerConnection, so this one cannot go on. `signals`: not handled yet. */
  remoteReplaced: (signals: SignalData[]) => void
  error: (error: unknown) => void
}

/**
 * One RTCPeerConnection to one remote participant, negotiated with the
 * "perfect negotiation" pattern: both sides may send offers at any time
 * (initial connect, adding tracks, ICE restart). On a collision the "polite"
 * side (smaller peer id) gives way, the other ignores the incoming offer.
 *
 * The very first offer always comes from the impolite side: both sides add
 * their tracks right away, so without this every new connection would start
 * with a collision, and in Chrome ICE gathering after the rollback is not
 * reliable. The polite side's tracks are attached when it answers.
 */
export class PeerLink extends Emitter<PeerLinkEvents> {
  readonly pc: RTCPeerConnection
  readonly remoteId: string
  readonly polite: boolean

  #send: (data: SignalData) => void
  #receive: MediaAllowed
  #makingOffer = false
  #ignoreOffer = false
  #closed = false
  /** Polite side waits for the first remote description before offering. */
  #mayOffer: boolean
  /** Incoming signals are applied strictly one after another. */
  #queue: Promise<void> = Promise.resolve()
  #pending: SignalData[] = []
  #recoverTimer?: ReturnType<typeof setTimeout>
  #fallbackStream?: MediaStream
  /** Start of the current connection attempt (creation, or the last loss). */
  #attemptStart = Date.now()
  #candidates = { host: 0, srflx: 0, prflx: 0, relay: 0 }
  #iceErrors: { code: number, url: string }[] = []
  #timeout?: ReturnType<typeof setTimeout>

  constructor(options: PeerLinkOptions) {
    super()
    this.remoteId = options.remoteId
    this.polite = options.selfId < options.remoteId
    this.#send = options.sendSignal
    this.#receive = options.receive
    this.#mayOffer = !this.polite || !!options.offerFirst

    const pc = options.createPeerConnection(options.rtcConfig)
    this.pc = pc

    pc.onnegotiationneeded = async () => {
      if (!this.#mayOffer) return // re-fires after the first answer if still needed
      try {
        this.#makingOffer = true
        await pc.setLocalDescription()
        if (pc.localDescription) this.#send({ description: pc.localDescription.toJSON() })
      } catch (err) {
        this.emit('error', err)
      } finally {
        this.#makingOffer = false
      }
    }
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return
      const type = candidate.type ?? /\btyp (host|srflx|prflx|relay)\b/.exec(candidate.candidate)?.[1]
      if (type && type in this.#candidates) this.#candidates[type as keyof IceDiagnostics['candidates']]++
      this.#send({ candidate: candidate.toJSON() })
    }
    pc.onicecandidateerror = (e: Event) => {
      const { errorCode, url } = e as RTCPeerConnectionIceErrorEvent
      if (!url || this.#iceErrors.length >= MAX_ICE_ERRORS) return
      if (!this.#iceErrors.some(x => x.code === errorCode && x.url === url)) this.#iceErrors.push({ code: errorCode, url: url.slice(0, 200) })
    }
    pc.ontrack = ({ track, streams }) => {
      const all = this.#receive.audio && this.#receive.video
      if (!all && !this.#receive[track.kind as 'audio' | 'video']) return
      let stream = all ? streams[0] : undefined // theirs may have more in it than it should
      if (!stream) {
        stream = this.#fallbackStream ??= new MediaStream()
        stream.addTrack(track)
      }
      this.emit('stream', stream)
    }
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState
      this.emit('connectionState', state)
      if (state === 'connected') void this.#reportConnected()
      else if (state === 'failed') this.#reportFailed('ice_failed')
      else if (state === 'disconnected') this.#startAttempt()
    }
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce()
    }

    this.#startAttempt()

    const tracks = options.localStream?.getTracks().filter(t => options.send[t.kind as 'audio' | 'video']) ?? []
    if (tracks.length > 0) {
      for (const track of tracks) pc.addTrack(track, options.localStream!)
    } else {
      // Receive-only participant: still negotiate audio + video from the others.
      pc.addTransceiver('audio', { direction: 'recvonly' })
      pc.addTransceiver('video', { direction: 'recvonly' })
    }
    this.#refuseMedia()
  }

  /** Tells the browser not to receive what the other side may not send, whatever they offer. */
  #refuseMedia() {
    if (this.#receive.audio && this.#receive.video) return
    for (const t of this.pc.getTransceivers()) {
      if (this.#receive[t.receiver.track.kind as 'audio' | 'video']) continue
      if (t.direction === 'sendrecv') t.direction = 'sendonly'
      else if (t.direction === 'recvonly') t.direction = 'inactive'
    }
  }

  /** New connection attempt: restart the clock and the timeout. */
  #startAttempt() {
    this.#attemptStart = Date.now()
    clearTimeout(this.#timeout)
    this.#timeout = setTimeout(() => {
      if (this.pc.connectionState !== 'connected') this.#reportFailed('timeout')
    }, CONNECT_TIMEOUT_MS)
  }

  #diagnostics(): IceDiagnostics {
    return { candidates: { ...this.#candidates }, iceErrors: [...this.#iceErrors] }
  }

  #reportFailed(reason: 'ice_failed' | 'timeout') {
    clearTimeout(this.#timeout)
    this.#emitReport({ state: 'failed', connectMs: Date.now() - this.#attemptStart, reason, ...this.#diagnostics() })
  }

  async #reportConnected(): Promise<void> {
    clearTimeout(this.#timeout)
    const connectMs = Date.now() - this.#attemptStart
    let path: ConnectionPath | null = null
    try {
      path = connectionPath(await this.pc.getStats())
    } catch {
      // Stats are best effort; still report the connection.
    }
    this.#emitReport({
      state: 'connected',
      connectMs,
      ...(path ?? { route: null, localCandidate: null, remoteCandidate: null, protocol: null, relayProtocol: null, rttMs: null }),
      ...this.#diagnostics()
    })
  }

  #emitReport(report: ConnectionReport) {
    if (this.#closed) return
    this.emit('report', report)
    if (report.state === 'failed' && report.reason === 'ice_failed') this.#startAttempt() // ICE restart follows
  }

  /**
   * Puts `track` in place of what we send for its kind (device switch, camera
   * turned on/off). Uses the existing sender when there is one (no
   * renegotiation); otherwise adds the track, and perfect negotiation does the rest.
   */
  async replaceTrack(kind: 'audio' | 'video', track: MediaStreamTrack | null, stream: MediaStream | null): Promise<void> {
    if (this.#closed) return
    const pc = this.pc
    const transceiver = pc.getTransceivers().find(t => t.currentDirection !== 'stopped' && (t.sender.track?.kind ?? t.receiver.track?.kind) === kind)
    if (transceiver) {
      await transceiver.sender.replaceTrack(track)
      if (track && transceiver.direction === 'recvonly') transceiver.direction = 'sendrecv' // renegotiates
      else if (track && transceiver.direction === 'inactive') transceiver.direction = 'sendonly' // ditto, refuses theirs
      if (track && stream) transceiver.sender.setStreams?.(stream)
      return
    }
    if (track) {
      pc.addTrack(track, ...(stream ? [stream] : []))
      this.#refuseMedia()
    }
  }

  handleSignal(data: SignalData): Promise<void> {
    this.#pending.push(data)
    this.#queue = this.#queue
      .then(() => {
        const next = this.#pending.shift()
        return next && this.#apply(next)
      })
      .catch(err => this.emit('error', err))
    return this.#queue
  }

  async #apply(data: SignalData): Promise<void> {
    if (this.#closed) return
    const pc = this.pc

    if ('description' in data) {
      const description = data.description
      const known = fingerprint(pc.remoteDescription)
      const theirs = fingerprint(description)
      if (known && theirs && known !== theirs) {
        this.emit('remoteReplaced', [data, ...this.#pending.splice(0)])
        return
      }
      // Both sides repeat what may have been lost after a reconnect, so an answer can come twice.
      if (description.type === 'answer' && pc.signalingState !== 'have-local-offer') return
      const collision = description.type === 'offer' && (this.#makingOffer || pc.signalingState !== 'stable')
      this.#ignoreOffer = !this.polite && collision
      if (this.#ignoreOffer) return

      await pc.setRemoteDescription(description) // rolls back our own offer if needed
      this.#mayOffer = true
      if (description.type === 'offer') {
        this.#refuseMedia()
        await pc.setLocalDescription()
        if (pc.localDescription) this.#send({ description: pc.localDescription.toJSON() })
      }
      return
    }

    try {
      await pc.addIceCandidate(data.candidate)
    } catch (err) {
      // Candidates for an offer we ignored are expected to fail.
      if (!this.#ignoreOffer) throw err
    }
  }

  /**
   * Back after a signaling outage. A connection that works is left alone; what may have got
   * lost in between (an offer, its answer, candidates) is made up for.
   */
  recover(): void {
    if (this.#closed) return
    clearTimeout(this.#recoverTimer)
    const pc = this.pc
    if (pc.signalingState === 'have-local-offer' && pc.localDescription) {
      this.#send({ description: pc.localDescription.toJSON() }) // with all candidates found so far
      return
    }
    if (pc.connectionState === 'connected' || !this.#mayOffer) return
    if (!this.polite) return pc.restartIce()
    this.#recoverTimer = setTimeout(() => {
      if (!this.#closed && pc.connectionState !== 'connected' && pc.signalingState === 'stable') pc.restartIce()
    }, POLITE_RECOVER_MS)
  }

  /** New STUN/TURN servers for future ICE restarts (the running connection is not touched). */
  setIceServers(iceServers: RTCIceServer[]): void {
    if (this.#closed) return
    try {
      this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers })
    } catch {
      // Not supported or refused: the connection keeps its servers.
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timeout)
    clearTimeout(this.#recoverTimer)
    this.pc.onnegotiationneeded = null
    this.pc.onicecandidateerror = null
    this.pc.onicecandidate = null
    this.pc.ontrack = null
    this.pc.onconnectionstatechange = null
    this.pc.oniceconnectionstatechange = null
    this.pc.close()
    this.removeAllListeners()
  }
}
