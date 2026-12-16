/**
 * How a peer connection actually got through: direct (host/srflx/prflx
 * candidates) or via a TURN relay, plus transport and round-trip time.
 * Read from RTCPeerConnection.getStats() once the connection is up.
 */

export type CandidateType = 'host' | 'srflx' | 'prflx' | 'relay'
export type ConnectionRoute = 'direct' | 'relay'

export interface ConnectionPath {
  /** `null` when the browser gave no stats. */
  route: ConnectionRoute | null
  localCandidate: CandidateType | null
  remoteCandidate: CandidateType | null
  /** Transport between the two ends of the selected pair. */
  protocol: 'udp' | 'tcp' | null
  /** For a local relay candidate: how we talk to the TURN server. */
  relayProtocol: 'udp' | 'tcp' | 'tls' | null
  rttMs: number | null
}

const CANDIDATE_TYPES = new Set(['host', 'srflx', 'prflx', 'relay'])

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : null
}

/** Finds the selected candidate pair in a stats report; `null` if there is none yet. */
export function connectionPath(report: RTCStatsReport): ConnectionPath | null {
  const stats = new Map<string, Record<string, unknown>>()
  report.forEach((s: Record<string, unknown>) => stats.set(s.id as string, s))

  let pair: Record<string, unknown> | undefined
  // Chrome/Safari: the transport names the selected pair.
  for (const s of stats.values()) {
    if (s.type === 'transport' && typeof s.selectedCandidatePairId === 'string') {
      pair = stats.get(s.selectedCandidatePairId)
      if (pair) break
    }
  }
  // Firefox: flagged on the pair itself.
  pair ??= [...stats.values()].find(s => s.type === 'candidate-pair' && (s.selected === true || (s.nominated === true && s.state === 'succeeded')))
  if (!pair) return null

  const local = stats.get(pair.localCandidateId as string)
  const remote = stats.get(pair.remoteCandidateId as string)
  const type = (c?: Record<string, unknown>) => (CANDIDATE_TYPES.has(c?.candidateType as string) ? c!.candidateType as CandidateType : null)
  const localCandidate = type(local)
  const remoteCandidate = type(remote)
  const rtt = typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null

  return {
    route: localCandidate === 'relay' || remoteCandidate === 'relay' ? 'relay' : 'direct',
    localCandidate,
    remoteCandidate,
    protocol: pick(local?.protocol, ['udp', 'tcp'] as const),
    relayProtocol: localCandidate === 'relay' ? pick(local?.relayProtocol, ['udp', 'tcp', 'tls'] as const) : null,
    rttMs: rtt
  }
}
