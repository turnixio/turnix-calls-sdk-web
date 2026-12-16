/**
 * Signaling protocol v1, client side.
 * Mirrors turnix-signaling-server/src/protocol.ts. Keep both in sync until it
 * moves into a shared package.
 */

export const PROTOCOL_VERSION = 1

/** Largest `data` of a `message`, in bytes of its JSON text (UTF-8). */
export const MAX_MESSAGE_BYTES = 4096

export interface MediaState {
  audio: boolean
  video: boolean
  /** The video is a shared screen (not sent by older SDKs). */
  screen?: boolean
}

/** From the join token. */
export type Role = 'publisher' | 'viewer'

export interface PeerInfo {
  id: string
  name: string
  userId: string | null
  media: MediaState
  /** Absent = `publisher`. A viewer sends no media and neither sees nor is seen by other viewers. */
  role?: Role
  /** Viewers only: may send their microphone. */
  canTalk?: boolean
}

/** WebSocket close code: a newer connection with the same `session` took over. */
export const CLOSE_REPLACED = 4001

export type ClientMessage =
  /**
   * `session`: secret of this call, the same on every rejoin. The participant id is derived
   * from it, so it stays the same, also after a restart of the server.
   */
  | { type: 'join', room?: string, token?: string, name?: string, media?: Partial<MediaState>, sdk?: string, session?: string }
  | { type: 'update', media: Partial<MediaState> }
  | { type: 'signal', to: string, data: SignalData }
  /** Application data (any JSON value) for one peer, or for everybody else in the room without `to`. */
  | { type: 'message', to?: string, data: unknown }
  | { type: 'report', peer: string, connection: ConnectionReportData }
  /** Ask for fresh TURN credentials; answered with `ice`. */
  | { type: 'ice' }
  | { type: 'leave' }
  | { type: 'ping' }

/** How the connection to one peer went (call tracking only, never relayed to peers). */
export interface ConnectionReportData {
  state: 'connected' | 'failed'
  connect_ms: number
  route?: 'direct' | 'relay' | null
  local?: 'host' | 'srflx' | 'prflx' | 'relay' | null
  remote?: 'host' | 'srflx' | 'prflx' | 'relay' | null
  protocol?: 'udp' | 'tcp' | null
  relay_protocol?: 'udp' | 'tcp' | 'tls' | null
  rtt_ms?: number | null
  /** failed only: ICE gave up, or not connected after 20 s */
  reason?: 'ice_failed' | 'timeout'
  /** Local candidates gathered by type (relay = TURN worked for us). */
  candidates?: { host: number, srflx: number, prflx: number, relay: number }
  /** STUN/TURN errors seen by the browser (401 = credentials rejected, 701 = unreachable). */
  ice_errors?: { code: number, url: string }[]
}

export type ServerErrorCode =
  | 'bad_message'
  | 'unauthorized'
  | 'invalid_room'
  | 'already_joined'
  | 'not_joined'
  | 'room_full'
  | 'unknown_peer'
  /** A `message` with more than MAX_MESSAGE_BYTES of data; not delivered. */
  | 'message_too_large'
  /** Too many `message`s in a short time; not delivered. */
  | 'rate_limited'

export type ServerMessage =
  /**
   * `resumed`: the server had kept our place (the others did not see us leave).
   * `server`: id of this run of the server; a new one means it was restarted.
   * `iceExpiresIn`: seconds until the servers run out (`iceExpiresAt` needs a correct clock).
   */
  | { type: 'joined', room: string, self: PeerInfo, peers: PeerInfo[], iceServers?: RTCIceServer[], iceExpiresAt?: string, iceExpiresIn?: number, server?: string, resumed?: boolean }
  /** Reply to `ice`. Empty list = nothing new right now, keep the current servers. */
  | { type: 'ice', iceServers: RTCIceServer[], iceExpiresAt?: string, iceExpiresIn?: number }
  | { type: 'peer-joined', peer: PeerInfo }
  /** Someone lost their signaling connection for a moment and is back; they never left the room. */
  | { type: 'peer-resumed', peer: PeerInfo }
  | { type: 'peer-updated', peer: PeerInfo }
  | { type: 'peer-left', peerId: string }
  | { type: 'signal', from: string, data: SignalData }
  /** Application data from a peer. */
  | { type: 'message', from: string, data: unknown }
  | { type: 'left' }
  | { type: 'pong' }
  | { type: 'error', code: ServerErrorCode, message: string }

/** What the SDK puts into `signal.data` (the server does not look at it). */
export type SignalData =
  | { description: RTCSessionDescriptionInit }
  | { candidate: RTCIceCandidateInit }
