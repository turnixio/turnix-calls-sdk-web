import { Emitter } from './emitter.ts'
import { PeerLink, type ConnectionReport, type MediaAllowed } from './peer.ts'
import { CLOSE_REPLACED, MAX_MESSAGE_BYTES, type ConnectionReportData, type MediaState, type PeerInfo, type Role, type ServerErrorCode, type ServerMessage } from './protocol.ts'
import { SignalingClient } from './signaling.ts'
import type { ConnectionRoute } from './stats.ts'
import type { LocalMedia, MediaKind } from './media.ts'
import { SDK_ID } from './version.ts'

/**
 * `reconnecting`: the signaling connection was lost, the SDK is rejoining. Audio and video
 * usually keep running meanwhile. Ends in `joined`, or in `left` when it did not work out.
 */
export type CallState = 'idle' | 'connecting' | 'joined' | 'reconnecting' | 'left'

export type ParticipantConnectionState = RTCPeerConnectionState

/** A remote participant. Objects passed to handlers are snapshots. */
export interface Participant {
  id: string
  name: string
  /** Your app's user id from their join token, `null` without one. */
  userId: string | null
  /** From their join token. Viewers watch: they send no video, and no audio unless `canTalk`. */
  role: Role
  /** May send audio: always true for publishers, for viewers as their join token says. */
  canTalk: boolean
  /** Remote audio/video, `null` until the first track arrives. */
  stream: MediaStream | null
  connectionState: ParticipantConnectionState
  /** `'relay'` = media goes through a TURN server; `null` until connected. */
  route: ConnectionRoute | null
  /** Mic on, as announced by the participant (false = muted or no mic). */
  audioEnabled: boolean
  /** Camera on, as announced by the participant (false = off or no camera). */
  videoEnabled: boolean
  /** The video is a shared screen, not the camera. */
  screenSharing: boolean
}

export interface LocalParticipant {
  id: string
  name: string
  userId: string | null
  /** From your join token; `publisher` without a role. */
  role: Role
  /** You may send audio. */
  canTalk: boolean
  audioEnabled: boolean
  videoEnabled: boolean
  screenSharing: boolean
}

/** Turnix API, used by the client-only mode (`publicKey`). */
export const DEFAULT_API_URL = 'https://turnix.io/api/v1'

/** What `tokenProvider` returns. The response of `POST /api/v1/callsdk/tokens` works as it is. */
export interface CallToken {
  token: string
  signalingUrl?: string
  signaling_url?: string
}

/** Link people can use to join, e.g. from `TurnixCall.createInviteLink()`. */
export interface InviteLink {
  url: string
  /** ISO time; the call window shows it as "valid until". */
  expiresAt?: string | null
}

export interface TurnixCallOptions {
  /**
   * Gets a fresh join token from your backend. Called for every automatic rejoin (join
   * tokens are short-lived), and for the first join when `join()` gets no `token`. When it
   * throws, the SDK tries again later; throw a `TurnixCallError` with the code
   * `unauthorized` to end the call instead (e.g. the user was signed out).
   */
  tokenProvider?: () => Promise<CallToken>
  /**
   * How long to try to get back into the call after the signaling connection was lost, in
   * milliseconds. Default 5 minutes; `Infinity` = until `leave()`; `0` = don't reconnect.
   */
  reconnectTimeoutMs?: number
  /**
   * e.g. `wss://signal.turnix.io/v1` or `ws://localhost:8787/v1`. Not needed with
   * `publicKey`: Turnix then tells the SDK where to connect.
   */
  signalingUrl?: string
  /**
   * Client-only mode, no backend: the project's public key (`tpk_…`, dashboard →
   * Calls → Setup). The SDK gets the join token from Turnix by itself. Works only
   * from the websites listed for the key. Everyone joins as a guest with the name
   * they give; for verified users issue join tokens from your backend instead.
   */
  publicKey?: string
  /** Turnix API base for `publicKey`. Default `https://turnix.io/api/v1`. */
  apiUrl?: string
  /**
   * STUN/TURN servers. Leave unset with Turnix-hosted signaling: every
   * participant then gets its own Turnix TURN credentials on join (nearest
   * region, billed as relay traffic). Set it to use your own servers instead.
   */
  iceServers?: RTCIceServer[]
  /** Force all traffic through TURN (`'relay'`). Default `'all'`. */
  iceTransportPolicy?: RTCIceTransportPolicy
  /** Advanced/testing: custom RTCPeerConnection construction. */
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection
}

export interface JoinOptions {
  /**
   * Join token from your backend (`POST /api/v1/callsdk/tokens`). Not needed with
   * `tokenProvider`, with `publicKey` (client-only mode) or on a local dev server.
   */
  token?: string
  /** Display name shown to the others (a name in the token takes precedence). */
  name?: string
  /** Camera/mic to send. Omit (or `null`) to join receive-only. */
  localStream?: MediaStream | null
  /**
   * Camera/mic from `LocalMedia.create()` (instead of `localStream`). The call
   * follows its device switches and on/off changes automatically.
   */
  localMedia?: LocalMedia
}

export interface JoinResult {
  self: LocalParticipant
  participants: Participant[]
  /** False: no TURN server, see `TurnixCall.turnAvailable`. */
  turnAvailable: boolean
}

export interface SendMessageOptions {
  /** Participant id. Leave out to send to everybody else in the room. */
  to?: string
}

/**
 * `rate_limited`: too many messages (`sendMessage`), or in the client-only mode too
 * many joins or too many calls at once for the project.
 */
export type TurnixCallErrorCode = ServerErrorCode | 'connection_failed' | 'connection_lost' | 'invalid_state' | 'peer_error'

/** Whether trying the same again a little later can work. Meanings: README, "Errors". */
export const RETRYABLE: Record<TurnixCallErrorCode, boolean> = {
  connection_failed: true,
  connection_lost: true,
  rate_limited: true,
  unauthorized: false,
  room_full: false,
  invalid_room: false,
  invalid_state: false,
  already_joined: false,
  not_joined: false,
  bad_message: false,
  message_too_large: false,
  unknown_peer: false,
  peer_error: false
}

/** `code` says what happened, `message` is for developers: don't show it to end users. */
export class TurnixCallError extends Error {
  readonly code: TurnixCallErrorCode
  /** Trying again by itself, after a pause, can help. */
  readonly retryable: boolean
  constructor(code: TurnixCallErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'TurnixCallError'
    this.code = code
    // A lost connection that could not be restored: what stopped it decides.
    const reason = code === 'connection_lost' && options?.cause instanceof TurnixCallError ? options.cause.code : code
    this.retryable = RETRYABLE[reason] ?? false
  }
}

/**
 * Something the app should know although the call goes on.
 * `no_turn`: no TURN server, so people behind strict firewalls may not connect.
 */
export interface TurnixCallWarning {
  code: 'no_turn'
  /** For developers. */
  message: string
}

export type TurnixCallEvents = {
  stateChanged: (state: CallState) => void
  participantJoined: (participant: Participant) => void
  participantLeft: (participant: Participant) => void
  /** Stream or connection state of a participant changed. */
  participantUpdated: (participant: Participant) => void
  /** Your own mic/camera state changed (setMicrophoneEnabled/setCameraEnabled). */
  selfUpdated: (self: LocalParticipant) => void
  /** App data another participant sent with `sendMessage`. Check `data` before using it: any participant can send anything. */
  message: (participant: Participant, data: unknown) => void
  error: (error: TurnixCallError) => void
  /** The call goes on, but something is not right. Register before `join()`. */
  warning: (warning: TurnixCallWarning) => void
}

interface RemoteEntry {
  participant: Participant
  link: PeerLink
  /** Not back yet after a restart of the signaling server; gone when the timer fires. */
  missing?: ReturnType<typeof setTimeout>
  /** New connections made because the other side had a new one. */
  relinks: number
}

type JoinedMessage = Extract<ServerMessage, { type: 'joined' }>

/** One stay in a room, from `join()` to `leave()`, over any number of signaling connections. */
interface Stay {
  room: string
  options: JoinOptions
  /** Keeps our participant id the same over reconnects. */
  secret: string
  signalingUrl?: string
  /** Run of the signaling server we were last connected to. */
  server?: string
  joinedAt: number
  /** Rejoins in a row that did not last. */
  attempts: number
  /** Ends the wait for the next attempt. */
  wake?: () => void
}

/**
 * A call in one room: a mesh of peer-to-peer connections, one per remote
 * participant, set up through the Turnix signaling server.
 *
 * ```ts
 * const call = new TurnixCall({ signalingUrl: 'ws://localhost:8787/v1' })
 * call.on('participantUpdated', p => attach(p.id, p.stream))
 * await call.join('daily-standup', { name: 'Alice', localStream })
 * ```
 */
export class TurnixCall extends Emitter<TurnixCallEvents> {
  readonly options: TurnixCallOptions
  #state: CallState = 'idle'
  #signaling?: SignalingClient
  #self?: LocalParticipant
  #room?: string
  #localStream: MediaStream | null = null
  #remotes = new Map<string, RemoteEntry>()
  /** ICE servers the signaling server issued for this join. */
  #issuedIceServers: RTCIceServer[] = []
  #iceTimer?: ReturnType<typeof setTimeout>
  /** When the issued servers stop accepting new connections, in `performance.now()` time: the clock may be wrong or change. */
  #iceExpiresAt = Infinity
  #iceRetryMs = ICE_RETRY_MS
  #warnedNoTurn = false
  #unfollowMedia?: () => void
  #localMedia?: LocalMedia
  #stay?: Stay

  constructor(options: TurnixCallOptions) {
    super()
    this.options = options
  }

  get state(): CallState { return this.#state }
  get room(): string | undefined { return this.#room }
  get self(): LocalParticipant | undefined { return this.#self ? { ...this.#self } : undefined }
  get localStream(): MediaStream | null { return this.#localStream }
  /** ICE servers in use: `options.iceServers`, or the ones issued on join. */
  get iceServers(): RTCIceServer[] { return this.options.iceServers ?? this.#issuedIceServers }
  /**
   * Whether new connections can go through a TURN server. Without one, people behind
   * strict firewalls or mobile networks may see and hear nobody. False outside a call,
   * unless `options.iceServers` has a TURN server.
   */
  get turnAvailable(): boolean {
    if (!this.iceServers.some(s => [s.urls].flat().some(url => /^turns?:/i.test(url)))) return false
    return !!this.options.iceServers || performance.now() < this.#iceExpiresAt
  }

  get participants(): Participant[] {
    return [...this.#remotes.values()].map(r => ({ ...r.participant }))
  }

  async join(room: string, options: JoinOptions = {}): Promise<JoinResult> {
    if (this.#stay) throw new TurnixCallError('invalid_state', `Cannot join while ${this.#state}`)
    const stay: Stay = { room, options, secret: randomSecret(), joinedAt: 0, attempts: 0 }
    this.#stay = stay
    this.#localStream = options.localMedia?.stream ?? options.localStream ?? null
    this.#localMedia = options.localMedia
    if (options.localMedia) {
      this.#unfollowMedia = options.localMedia.on('trackChanged', (kind, track) => { void this.replaceTrack(kind, track) })
    }
    this.#setState('connecting')
    try {
      await this.#enter(stay, false)
    } catch (err) {
      if (this.#stay === stay) this.#teardown('idle')
      throw err
    }
    return { self: { ...this.#self! }, participants: this.participants, turnAvailable: this.turnAvailable }
  }

  /** Leaves the room and closes all peer connections. Local tracks are not stopped. */
  leave(): void {
    if (this.#stay) this.#teardown('left')
  }

  /**
   * Mutes/unmutes the local microphone (no renegotiation). The others get the
   * new state as `audioEnabled` in `participantUpdated`.
   */
  setMicrophoneEnabled(enabled: boolean): void {
    this.#localStream?.getAudioTracks().forEach((t) => { t.enabled = enabled })
    this.#announceMedia()
  }

  /** Turns the local camera on/off (black frames, no renegotiation); announced like the mic. */
  setCameraEnabled(enabled: boolean): void {
    this.#localStream?.getVideoTracks().forEach((t) => { t.enabled = enabled })
    this.#announceMedia()
  }

  /**
   * Sends `track` instead of the current one of its kind to everybody (e.g.
   * after switching the microphone). `null` stops sending that kind. Not
   * needed with `localMedia`, which does this by itself.
   */
  async replaceTrack(kind: MediaKind, track: MediaStreamTrack | null): Promise<void> {
    const stream = this.#localStream
    if (stream && !stream.getTracks().includes(track!)) {
      // Keep localStream in sync (new participants get the current tracks). LocalMedia already did this.
      for (const old of kind === 'audio' ? stream.getAudioTracks() : stream.getVideoTracks()) {
        if (old !== track) stream.removeTrack(old)
      }
      if (track) stream.addTrack(track)
    }
    if (!allowedToSend(this.#self)[kind]) return // a viewer
    await Promise.all([...this.#remotes.values()].map(r => r.link.replaceTrack(kind, track, stream).catch((err: unknown) => {
      this.emit('error', new TurnixCallError('peer_error', `Could not switch ${kind} for ${r.participant.name}`, { cause: err }))
    })))
    this.#announceMedia()
  }

  /**
   * Client-only mode (`publicKey`): a link to the room you are in. It opens on Turnix's join
   * page in the browser, no account needed. Everybody in the room gets the same link; a new
   * one works for 24 hours. With join tokens, let your backend create the link instead
   * (`POST /api/v1/callsdk/rooms` with `link: true`).
   */
  async createInviteLink(): Promise<InviteLink> {
    const { publicKey, apiUrl } = this.options
    if (!publicKey) throw new TurnixCallError('invalid_state', 'Invite links need `publicKey`; with join tokens, create them in your backend')
    if (!this.#stay) throw new TurnixCallError('invalid_state', 'Join a room before creating an invite link')
    const body = await postPublic(apiUrl ?? DEFAULT_API_URL, 'invite', { key: publicKey, room: this.#stay.room })
    if (typeof body.url !== 'string') throw new TurnixCallError('connection_failed', 'Turnix sent no invite link')
    return { url: body.url, expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null }
  }

  /**
   * Sends app data (any JSON value, up to 4 KB) to one participant, or to
   * everybody else in the room. They get it as a `message` event. Goes through
   * the signaling server, in order; late joiners don't get earlier messages.
   *
   * Throws a `TurnixCallError` when it cannot be sent: `invalid_state` (not in
   * a call), `bad_message` (not JSON), `message_too_large`, `connection_lost`
   * (also while reconnecting: send it again once `state` is `joined`).
   * What only the server can tell arrives as an `error` event: `rate_limited`
   * (20 at once, then 10 per second) and `unknown_peer` (`to` is not in the room).
   */
  sendMessage(data: unknown, options: SendMessageOptions = {}): void {
    if (this.#state !== 'joined' && this.#state !== 'reconnecting') {
      throw new TurnixCallError('invalid_state', 'Join a room before sending messages')
    }
    let json: string | undefined
    try {
      json = JSON.stringify(data)
    } catch (err) {
      throw new TurnixCallError('bad_message', 'Message data must be JSON', { cause: err })
    }
    if (json === undefined) throw new TurnixCallError('bad_message', 'Message data must be JSON')
    const bytes = new TextEncoder().encode(json).length
    if (bytes > MAX_MESSAGE_BYTES) {
      throw new TurnixCallError('message_too_large', `Message is ${bytes} bytes (max ${MAX_MESSAGE_BYTES})`)
    }
    if (!this.#signaling?.send({ type: 'message', to: options.to, data })) {
      throw new TurnixCallError('connection_lost', 'No connection to the signaling server')
    }
  }

  // ---- internals ------------------------------------------------------------

  #setState(state: CallState) {
    if (this.#state === state) return
    this.#state = state
    this.emit('stateChanged', state)
  }

  /** Media state derived from the local tracks: on = has a track and it's enabled. */
  #currentMedia(): MediaState {
    const on = (tracks: MediaStreamTrack[] = []) => tracks.length > 0 && tracks.some(t => t.enabled)
    const may = allowedToSend(this.#self)
    return {
      audio: may.audio && on(this.#localStream?.getAudioTracks()),
      video: may.video && on(this.#localStream?.getVideoTracks()),
      screen: may.video && (this.#localMedia?.screenSharing ?? false)
    }
  }

  #announceMedia() {
    if (!this.#self) return
    const media = this.#currentMedia()
    if (media.audio === this.#self.audioEnabled && media.video === this.#self.videoEnabled && media.screen === this.#self.screenSharing) return
    this.#self.audioEnabled = media.audio
    this.#self.videoEnabled = media.video
    this.#self.screenSharing = !!media.screen
    this.#signaling?.send({ type: 'update', media })
    this.emit('selfUpdated', { ...this.#self })
  }

  /** Connects to the signaling server and joins the room: the first time, or again. */
  async #enter(stay: Stay, again: boolean): Promise<void> {
    const gone = () => new TurnixCallError('invalid_state', 'Left before the join finished')
    const { token, signalingUrl } = await this.#getToken(stay, again)
    if (this.#stay !== stay) throw gone()
    const url = this.options.signalingUrl ?? signalingUrl ?? stay.signalingUrl
    if (!url) {
      throw new TurnixCallError('invalid_state', 'Set `signalingUrl`, or `publicKey` for the client-only mode')
    }
    stay.signalingUrl = url

    const signaling = new SignalingClient(url)
    this.#signaling = signaling
    await new Promise<void>((resolve, reject) => {
      let joined = false
      const fail = (err: TurnixCallError) => {
        clearTimeout(timer)
        if (this.#signaling === signaling) this.#signaling = undefined
        reject(this.#stay === stay ? err : gone()) // first: closing fires `close`, which ends up here again
        signaling.close()
      }
      const timer = setTimeout(() => fail(new TurnixCallError('connection_failed', 'The signaling server did not answer')), JOIN_TIMEOUT_MS)

      signaling.on('message', (message) => {
        if (joined) return this.#onMessage(message)
        if (this.#stay !== stay) return fail(gone())
        if (message.type === 'joined') {
          joined = true
          clearTimeout(timer)
          this.#onJoined(stay, message, again)
          resolve()
        } else if (message.type === 'error') {
          fail(new TurnixCallError(message.code, message.message))
        }
      })
      signaling.on('close', ({ code }) => {
        if (!joined) return fail(new TurnixCallError('connection_lost', 'Signaling connection closed before joining'))
        if (this.#signaling !== signaling) return // leave() already cleaned up
        this.#signaling = undefined
        this.#onConnectionLost(stay, code)
      })
      signaling.connect().then(
        () => { signaling.send({ type: 'join', room: stay.room, token, name: stay.options.name, media: this.#currentMedia(), sdk: SDK_ID, session: stay.secret }) },
        (err: unknown) => fail(new TurnixCallError('connection_failed', 'Could not reach the signaling server', { cause: err }))
      )
    })
  }

  async #getToken(stay: Stay, again: boolean): Promise<{ token?: string, signalingUrl?: string }> {
    const { tokenProvider, publicKey, apiUrl } = this.options
    if (stay.options.token && !(again && tokenProvider)) return { token: stay.options.token }
    if (tokenProvider) {
      let issued: CallToken
      try {
        issued = await inTime(tokenProvider(), TOKEN_TIMEOUT_MS)
      } catch (err) {
        if (err instanceof TurnixCallError) throw err
        throw new TurnixCallError('connection_failed', `Could not get a join token: ${(err as Error)?.message ?? err}`, { cause: err })
      }
      if (typeof issued?.token !== 'string') throw new TurnixCallError('unauthorized', '`tokenProvider` did not return a token')
      return { token: issued.token, signalingUrl: issued.signalingUrl ?? issued.signaling_url }
    }
    if (publicKey) return requestPublicJoin(apiUrl ?? DEFAULT_API_URL, publicKey, stay.room, stay.options.name)
    return {}
  }

  #onConnectionLost(stay: Stay, code: number) {
    const timeoutMs = this.options.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS
    // Replaced = this call is connected somewhere else: coming back would throw that one out.
    if (timeoutMs <= 0 || code === CLOSE_REPLACED) return this.#giveUp('Lost the connection to the signaling server')
    if (Date.now() - stay.joinedAt > STABLE_MS) stay.attempts = 0
    for (const entry of this.#remotes.values()) clearTimeout(entry.missing)
    this.#setState('reconnecting')
    void this.#reconnect(stay, Date.now() + timeoutMs)
  }

  async #reconnect(stay: Stay, deadline: number): Promise<void> {
    while (this.#stay === stay) {
      await pause(stay, Math.min(reconnectDelay(stay.attempts++), Math.max(0, deadline - Date.now())))
      if (this.#stay !== stay) return
      try {
        return await this.#enter(stay, true)
      } catch (err) {
        if (this.#stay !== stay) return
        const error = err as TurnixCallError
        if (!error.retryable || Date.now() >= deadline) return this.#giveUp(`Could not get back into the call: ${error.message}`, error)
      }
    }
  }

  /** The call is over although nobody left it. */
  #giveUp(message: string, cause?: TurnixCallError) {
    this.#teardown('left')
    this.emit('error', new TurnixCallError('connection_lost', message, cause && { cause }))
  }

  #onJoined(stay: Stay, message: JoinedMessage, again: boolean) {
    const previous = this.#self
    this.#self = {
      id: message.self.id,
      name: message.self.name,
      userId: message.self.userId ?? null,
      ...rightsOf(message.self),
      audioEnabled: message.self.media.audio,
      videoEnabled: message.self.media.video,
      screenSharing: !!message.self.media.screen
    }
    this.#room = message.room
    const restarted = message.server !== stay.server
    stay.server = message.server
    stay.joinedAt = Date.now()
    // Coming back, the server may keep our place and then issues nothing new: the credentials we
    // have stay good, as they do when it was restarted. Otherwise they ended when our place did.
    if (!again || message.iceServers || !(message.resumed || restarted)) {
      this.#useIceServers(Array.isArray(message.iceServers) ? message.iceServers : [], message)
    } else {
      this.#scheduleIceRenewal(0) // an answer may have got lost with the connection
    }
    this.#setState('joined')
    if (again) this.#resync(message, previous, restarted)
    else for (const peer of message.peers) this.#addRemote(peer)
    this.#checkTurn()
  }

  /** Back in the room: bring the participants up to date, keeping connections that still work. */
  #resync(message: JoinedMessage, previous: LocalParticipant | undefined, restarted: boolean) {
    // With another role we are somebody new to the others, and send something else.
    const sameId = previous?.id === message.self.id && sameRights(previous, this.#self!)
    // The others still have their connection to us if the server kept our place, or if it was
    // restarted and they had to come back too. Otherwise they saw us leave and closed it.
    const kept = sameId && (!!message.resumed || restarted)
    if (kept && message.iceServers && !this.options.iceServers) {
      for (const r of this.#remotes.values()) r.link.setIceServers(this.#issuedIceServers)
    }
    if (!sameId) this.emit('selfUpdated', { ...this.#self! })

    const present = new Set(message.peers.map(p => p.id))
    for (const [id, entry] of [...this.#remotes]) {
      if (present.has(id)) continue
      // After a restart the others are rejoining as well, some later than us.
      if (kept && !message.resumed) this.#expectBack(id, entry)
      else this.#removeRemote(id)
    }
    for (const peer of message.peers) {
      const entry = this.#remotes.get(peer.id)
      if (entry && !kept) this.#relink(entry)
      this.#peerIsBack(peer)
    }
  }

  #expectBack(id: string, entry: RemoteEntry) {
    entry.missing = setTimeout(() => this.#removeRemote(id), MISSING_PEER_MS)
    ;(entry.missing as { unref?: () => void }).unref?.()
    this.#removeIfDead(entry)
  }

  /** Not back and not connected any more either: they are gone. */
  #removeIfDead(entry: RemoteEntry) {
    if (entry.missing && ['failed', 'closed'].includes(entry.link.pc.connectionState)) this.#removeRemote(entry.participant.id)
  }

  /** Somebody (re)joined; we may still have them, and the connection to them. */
  #peerIsBack(peer: PeerInfo) {
    const entry = this.#remotes.get(peer.id)
    if (!entry) return this.#addRemote(peer)
    clearTimeout(entry.missing)
    entry.missing = undefined
    const before = { ...entry.participant }
    this.#updateRemote(entry, peer)
    if (sameRights(before, entry.participant)) entry.link.recover()
    else this.#relink(entry)
  }

  #updateRemote({ participant }: RemoteEntry, peer: PeerInfo) {
    participant.name = peer.name
    participant.userId = peer.userId ?? null
    Object.assign(participant, rightsOf(peer))
    participant.audioEnabled = peer.media.audio
    participant.videoEnabled = peer.media.video
    participant.screenSharing = !!peer.media.screen
    this.emit('participantUpdated', { ...participant })
  }

  #onMessage(message: ServerMessage) {
    switch (message.type) {
      case 'peer-joined':
        this.#peerIsBack(message.peer)
        return
      case 'peer-resumed':
        this.#peerIsBack(message.peer)
        return
      case 'peer-updated': {
        const entry = this.#remotes.get(message.peer.id)
        if (entry) this.#updateRemote(entry, message.peer)
        return
      }
      case 'peer-left':
        this.#removeRemote(message.peerId)
        return
      case 'signal':
        void this.#remotes.get(message.from)?.link.handleSignal(message.data)
        return
      case 'message': {
        const entry = this.#remotes.get(message.from)
        if (entry) this.emit('message', { ...entry.participant }, message.data)
        return
      }
      case 'ice':
        if (Array.isArray(message.iceServers) && message.iceServers.length > 0) {
          this.#useIceServers(message.iceServers, message)
          // Connections that are up keep running; they only need the new servers for an ICE restart.
          if (!this.options.iceServers) for (const r of this.#remotes.values()) r.link.setIceServers(message.iceServers)
        }
        this.#checkTurn()
        return
      case 'error':
        this.emit('error', new TurnixCallError(message.code, message.message))
    }
  }

  #useIceServers(servers: RTCIceServer[], expires: { iceExpiresAt?: string, iceExpiresIn?: number }) {
    this.#issuedIceServers = servers
    const left = expires.iceExpiresIn !== undefined ? expires.iceExpiresIn * 1000
      : expires.iceExpiresAt ? Date.parse(expires.iceExpiresAt) - Date.now() : NaN
    this.#iceExpiresAt = Number.isFinite(left) ? performance.now() + left : Infinity
    this.#iceRetryMs = left > 0 ? Math.min(ICE_RETRY_MS, Math.max(1000, left / 5)) : ICE_RETRY_MS
    if (left > 0) this.#scheduleIceRenewal(Math.max(1000, left * 0.75))
    else if (!this.turnAvailable) this.#scheduleIceRenewal(this.#iceRetryMs) // perhaps later
    else this.#scheduleIceRenewal(null)
  }

  /** Warns once when there is no TURN server, and again if it was there in between. */
  #checkTurn() {
    if (this.turnAvailable) {
      this.#warnedNoTurn = false
      return
    }
    if (this.#warnedNoTurn) return
    this.#warnedNoTurn = true
    this.emit('warning', {
      code: 'no_turn',
      message: this.options.iceServers
        ? 'No TURN server in `iceServers`: people behind strict firewalls may not connect'
        : 'Turnix issued no TURN server: people behind strict firewalls may not connect. Check the plan and its data allowance (dashboard: Organization → Billing)'
    })
  }

  /**
   * TURN credentials from Turnix are short-lived. While in the call the SDK asks for
   * new ones before they run out, so people who join later and ICE restarts still get a relay.
   */
  #scheduleIceRenewal(delay: number | null) {
    clearTimeout(this.#iceTimer)
    this.#iceTimer = undefined
    if (delay === null || this.options.iceServers) return // own servers: nothing to renew
    this.#iceTimer = setTimeout(() => {
      // Until the answer has new servers, ask again: it may be empty, or never come.
      this.#scheduleIceRenewal(this.#iceRetryMs)
      this.#signaling?.send({ type: 'ice' })
      this.#checkTurn()
    }, delay)
    ;(this.#iceTimer as { unref?: () => void }).unref?.()
  }

  #addRemote(peer: PeerInfo) {
    if (!this.#self || this.#remotes.has(peer.id)) return
    const participant: Participant = {
      id: peer.id,
      name: peer.name,
      userId: peer.userId ?? null,
      ...rightsOf(peer),
      stream: null,
      connectionState: 'new',
      route: null,
      audioEnabled: peer.media.audio,
      videoEnabled: peer.media.video,
      screenSharing: !!peer.media.screen
    }
    const entry: RemoteEntry = { participant, link: this.#createLink(participant), relinks: 0 }
    this.#remotes.set(peer.id, entry)
    this.emit('participantJoined', { ...participant })
  }

  #createLink(participant: Participant, offerFirst = false): PeerLink {
    const peerId = participant.id
    const link = new PeerLink({
      selfId: this.#self!.id,
      remoteId: peerId,
      rtcConfig: {
        iceServers: this.iceServers,
        iceTransportPolicy: this.options.iceTransportPolicy ?? 'all'
      },
      localStream: this.#localStream,
      send: allowedToSend(this.#self),
      receive: allowedToSend(participant),
      sendSignal: data => this.#signaling?.send({ type: 'signal', to: peerId, data }),
      createPeerConnection: this.options.createPeerConnection ?? (config => new RTCPeerConnection(config)),
      offerFirst
    })
    link.on('stream', (stream) => {
      participant.stream = stream
      this.emit('participantUpdated', { ...participant })
    })
    link.on('connectionState', (state) => {
      participant.connectionState = state
      this.emit('participantUpdated', { ...participant })
      const entry = this.#remotes.get(peerId)
      if (entry?.link === link) this.#removeIfDead(entry)
    })
    link.on('report', (report) => {
      this.#signaling?.send({ type: 'report', peer: peerId, connection: toReportData(report) })
      if (report.state === 'connected' && report.route !== participant.route) {
        participant.route = report.route
        this.emit('participantUpdated', { ...participant })
      }
    })
    link.on('remoteReplaced', (signals) => {
      const entry = this.#remotes.get(peerId)
      if (entry?.link !== link || ++entry.relinks > MAX_RELINKS) return
      // An answer was meant for the connection we are about to close: start over with an offer.
      const first = signals[0]!
      const answered = 'description' in first && first.description.type === 'answer'
      this.#relink(entry, answered)
      if (!answered) for (const data of signals) void entry.link.handleSignal(data)
    })
    link.on('error', (err) => {
      this.emit('error', new TurnixCallError('peer_error', `Connection to ${participant.name} failed`, { cause: err }))
    })
    return link
  }

  /** New connection to a participant who is still there. */
  #relink(entry: RemoteEntry, offerFirst = false) {
    entry.link.close()
    Object.assign(entry.participant, { stream: null, connectionState: 'new', route: null })
    entry.link = this.#createLink(entry.participant, offerFirst)
    this.emit('participantUpdated', { ...entry.participant })
  }

  #removeRemote(peerId: string) {
    const entry = this.#remotes.get(peerId)
    if (!entry) return
    this.#remotes.delete(peerId)
    clearTimeout(entry.missing)
    entry.link.close()
    this.emit('participantLeft', { ...entry.participant })
  }

  #teardown(state: CallState) {
    const stay = this.#stay
    this.#stay = undefined
    stay?.wake?.()
    this.#unfollowMedia?.()
    this.#unfollowMedia = undefined
    this.#localMedia = undefined
    const signaling = this.#signaling
    this.#signaling = undefined
    signaling?.close()
    for (const id of [...this.#remotes.keys()]) this.#removeRemote(id)
    this.#self = undefined
    this.#room = undefined
    this.#issuedIceServers = []
    this.#iceExpiresAt = Infinity
    this.#iceRetryMs = ICE_RETRY_MS
    this.#warnedNoTurn = false
    clearTimeout(this.#iceTimer)
    this.#iceTimer = undefined
    this.#setState(state)
  }
}

type Rights = Pick<Participant, 'role' | 'canTalk'>

/** A server without roles, and publishers: everything is allowed. */
function rightsOf(peer: PeerInfo): Rights {
  return peer.role === 'viewer' ? { role: 'viewer', canTalk: !!peer.canTalk } : { role: 'publisher', canTalk: true }
}

const sameRights = (a: Rights | undefined, b: Rights) => a?.role === b.role && a.canTalk === b.canTalk

function allowedToSend(who: Rights | undefined): MediaAllowed {
  return who?.role === 'viewer' ? { audio: who.canTalk, video: false } : { audio: true, video: true }
}

/** Wait this long before asking again when the server had no TURN credentials (less when they live shorter than an hour). */
const ICE_RETRY_MS = 2 * 60_000

/** A join that got no answer by then has failed. */
const JOIN_TIMEOUT_MS = 20_000
const TOKEN_TIMEOUT_MS = 15_000
const RECONNECT_TIMEOUT_MS = 5 * 60_000
/** A connection that lasted this long was fine: the next loss starts again with short delays. */
const STABLE_MS = 10_000
/** After a restart of the signaling server, wait this long for somebody whose audio and video still run. */
const MISSING_PEER_MS = 60_000
const MAX_RELINKS = 5

/** 0.5, 1, 2, 4, 8, then 10 s; each up to 30% shorter or longer, so that not everybody comes at once. */
function reconnectDelay(attempt: number): number {
  return Math.min(10_000, 500 * 2 ** Math.min(attempt, 10)) * (0.7 + Math.random() * 0.6)
}

/** Waits; less when the device gets back online or the call ends. */
function pause(stay: Stay, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      stay.wake = undefined
      globalThis.removeEventListener?.('online', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    stay.wake = done
    globalThis.addEventListener?.('online', done)
  })
}

function inTime<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

function randomSecret(): string {
  return [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Client-only mode: join token for `room` from the Turnix API, by public key. */
async function requestPublicJoin(apiUrl: string, publicKey: string, room: string, name: string | undefined): Promise<{ token: string, signalingUrl: string }> {
  const body = await postPublic(apiUrl, 'join', { key: publicKey, room, name: name?.trim() || 'Guest' })
  if (typeof body.token !== 'string' || typeof body.signaling_url !== 'string') {
    throw new TurnixCallError('connection_failed', 'Turnix sent no join token')
  }
  return { token: body.token, signalingUrl: body.signaling_url }
}

/** `POST /callsdk/public/<action>`: the part of the Turnix API that works with the public key. */
async function postPublic(apiUrl: string, action: 'join' | 'invite', data: Record<string, string>): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await fetch(`${apiUrl.replace(/\/+$/, '')}/callsdk/public/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data)
    })
  } catch (err) {
    throw new TurnixCallError('connection_failed', 'Could not reach Turnix', { cause: err })
  }
  const body = (await res.json().catch(() => null) ?? {}) as Record<string, unknown>
  if (res.ok) return body
  const text = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : `Turnix refused the ${action} (HTTP ${res.status})`
  const code: TurnixCallErrorCode = res.status === 401 || res.status === 403 ? 'unauthorized'
    : res.status === 422 ? 'invalid_room'
      : res.status === 429 ? 'rate_limited' : 'connection_failed'
  throw new TurnixCallError(code, text)
}

function toReportData(report: ConnectionReport): ConnectionReportData {
  const diagnostics = { candidates: report.candidates, ice_errors: report.iceErrors }
  if (report.state === 'failed') return { state: 'failed', connect_ms: report.connectMs, reason: report.reason, ...diagnostics }
  return {
    ...diagnostics,
    state: 'connected',
    connect_ms: report.connectMs,
    route: report.route,
    local: report.localCandidate,
    remote: report.remoteCandidate,
    protocol: report.protocol,
    relay_protocol: report.relayProtocol,
    rtt_ms: report.rttMs
  }
}
