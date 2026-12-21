/**
 * TurnixCall against the real signaling server (sibling repo), with a fake
 * RTCPeerConnection: checks rooms, participants, signal routing and errors.
 * Real WebRTC media is covered by test/e2e/call.e2e.ts in a browser.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { startServer, type SignalingServer } from '../../turnix-signaling-server/src/server.ts'
import { TurnixCall, TurnixCallError, type Participant, type TurnixCallOptions } from '../src/index.ts'
import { RETRYABLE, type TurnixCallErrorCode } from '../src/call.ts'
import { connectionPath } from '../src/stats.ts'

class FakePeerConnection {
  static instances: FakePeerConnection[] = []
  readonly config: RTCConfiguration
  owner = ''
  readonly remoteDescriptions: RTCSessionDescriptionInit[] = []
  readonly candidates: RTCIceCandidateInit[] = []
  readonly transceivers: string[] = []
  signalingState: RTCSignalingState = 'stable'
  connectionState: RTCPeerConnectionState = 'new'
  iceConnectionState: RTCIceConnectionState = 'new'
  localDescription: { toJSON(): RTCSessionDescriptionInit } | null = null
  closed = false
  onnegotiationneeded: (() => void) | null = null
  onicecandidate: ((e: { candidate: unknown }) => void) | null = null
  ontrack: unknown = null
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null

  constructor(config: RTCConfiguration) {
    this.config = config
    FakePeerConnection.instances.push(this)
  }

  /** Minimal transceivers for replaceTrack tests. */
  readonly tx: { sender: { track: unknown, replaceTrack(t: unknown): Promise<void> }, receiver: { track: { kind: string } }, direction: string, currentDirection: string | null }[] = []
  #newTx(kind: string, track: unknown, direction: string) {
    const t = { sender: { track, async replaceTrack(nt: unknown) { t.sender.track = nt } }, receiver: { track: { kind } }, direction, currentDirection: null }
    this.tx.push(t)
  }

  addTransceiver(kind: string, init?: { direction?: string }) {
    this.transceivers.push(kind)
    this.#newTx(kind, null, init?.direction ?? 'sendrecv')
  }

  addTrack(track: { kind: string }) { this.#newTx(track.kind, track, 'sendrecv') }
  getTransceivers() { return this.tx }
  async setRemoteDescription(d: RTCSessionDescriptionInit) {
    this.remoteDescriptions.push(d)
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'
  }

  async setLocalDescription() {
    const type: RTCSdpType = this.signalingState === 'have-remote-offer' ? 'answer' : 'offer'
    this.signalingState = type === 'offer' ? 'have-local-offer' : 'stable'
    this.localDescription = { toJSON: () => ({ type, sdp: `fake-${type}` }) }
  }

  async addIceCandidate(c: RTCIceCandidateInit) { this.candidates.push(c) }
  restartIce() {}
  stats: Record<string, unknown>[] = []
  async getStats() { return new Map(this.stats.map(s => [s.id, s])) }
  close() { this.closed = true }

  /** Simulate the browser starting negotiation (e.g. after addTrack). */
  negotiate() { this.onnegotiationneeded?.() }
  setConnectionState(state: RTCPeerConnectionState) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }
}

const fakeFactory = (config: RTCConfiguration) => new FakePeerConnection(config) as unknown as RTCPeerConnection
const ownedFactory = (owner: string) => (config: RTCConfiguration) => {
  const pc = new FakePeerConnection(config)
  pc.owner = owner
  return pc as unknown as RTCPeerConnection
}
const pcOf = (owner: string) => FakePeerConnection.instances.find(p => p.owner === owner)!
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))

function waitFor<T>(call: TurnixCall, event: 'participantJoined' | 'participantLeft' | 'participantUpdated', match: (p: Participant) => boolean = () => true): Promise<Participant> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), 1000)
    const off = call.on(event, (p: Participant) => {
      if (!match(p)) return
      clearTimeout(timer)
      off()
      resolve(p as T & Participant)
    })
  })
}

test('SDK_VERSION matches package.json', async () => {
  const { SDK_VERSION } = await import('../src/index.ts')
  const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(SDK_VERSION, pkg.version)
})

describe('TurnixCall', () => {
  let server: SignalingServer
  let signalingUrl: string
  const calls: TurnixCall[] = []
  const newCall = (opts: { iceServers?: RTCIceServer[], owner?: string } = {}) => {
    const call = new TurnixCall({ signalingUrl, createPeerConnection: ownedFactory(opts.owner ?? ''), iceServers: opts.iceServers })
    calls.push(call)
    return call
  }

  before(async () => {
    server = await startServer({ maxParticipants: 2 })
    signalingUrl = `ws://127.0.0.1:${server.port}/v1`
  })
  after(async () => {
    calls.forEach(c => c.leave())
    await server.close()
  })

  test('join, see each other, leave', async () => {
    FakePeerConnection.instances = []
    const alice = newCall({ owner: 'alice', iceServers: [{ urls: 'turn:example.org', username: 'u', credential: 'p' }] })
    const bob = newCall({ owner: 'bob' })
    const states: string[] = []
    alice.on('stateChanged', s => states.push(s))

    const a = await alice.join('standup', { name: 'Alice' })
    assert.equal(a.self.name, 'Alice')
    assert.deepEqual(a.participants, [])
    assert.equal(alice.state, 'joined')

    const aliceSeesBob = waitFor(alice, 'participantJoined')
    const b = await bob.join('standup', { name: 'Bob' })
    assert.deepEqual(b.participants.map(p => p.name), ['Alice'])
    assert.equal((await aliceSeesBob).name, 'Bob')

    // ICE servers are passed to the peer connections; receive-only negotiates audio+video.
    await tick()
    assert.equal(pcOf('bob').config.iceServers?.length, 0)
    assert.deepEqual(pcOf('bob').transceivers, ['audio', 'video'])
    assert.equal(pcOf('alice').config.iceServers?.length, 1)

    const left = waitFor(alice, 'participantLeft')
    bob.leave()
    assert.equal((await left).name, 'Bob')
    assert.equal(bob.state, 'left')
    assert.equal(alice.participants.length, 0)
    alice.leave()
    assert.deepEqual(states, ['connecting', 'joined', 'left'])
  })

  test('routes offer/answer/candidates between the two peer connections', async () => {
    FakePeerConnection.instances = []
    const alice = newCall({ owner: 'alice' })
    const bob = newCall({ owner: 'bob' })
    await alice.join('negotiate', { name: 'Alice' })
    await bob.join('negotiate', { name: 'Bob' })
    await tick()

    // The impolite side (larger peer id) makes the first offer; the polite one
    // must not offer before it has received a remote description.
    const aliceIsPolite = alice.self!.id < bob.self!.id
    const [politePc, impolitePc] = aliceIsPolite ? [pcOf('alice'), pcOf('bob')] : [pcOf('bob'), pcOf('alice')]
    const [politeCall, impoliteName] = aliceIsPolite ? [alice, 'Bob'] : [bob, 'Alice']

    politePc.negotiate()
    await tick()
    assert.equal(impolitePc.remoteDescriptions.length, 0, 'polite side must wait for the first offer')

    impolitePc.negotiate()
    await tick()
    assert.deepEqual(politePc.remoteDescriptions, [{ type: 'offer', sdp: 'fake-offer' }])
    assert.deepEqual(impolitePc.remoteDescriptions, [{ type: 'answer', sdp: 'fake-answer' }])

    // After the first exchange the polite side may renegotiate too.
    politePc.negotiate()
    await tick()
    assert.equal(impolitePc.remoteDescriptions.at(-1)?.type, 'offer')

    politePc.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'candidate:1', sdpMid: '0' }) } })
    await tick()
    assert.deepEqual(impolitePc.candidates, [{ candidate: 'candidate:1', sdpMid: '0' }])

    const updated = waitFor(politeCall, 'participantUpdated', p => p.connectionState === 'connected')
    politePc.stats = [
      { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
      { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', currentRoundTripTime: 0.0384 },
      { id: 'L1', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' },
      { id: 'R1', type: 'remote-candidate', candidateType: 'srflx', protocol: 'udp' }
    ]
    const routed = waitFor(politeCall, 'participantUpdated', p => p.route === 'relay')
    politePc.setConnectionState('connected')
    assert.equal((await updated).name, impoliteName)
    assert.equal((await routed).route, 'relay')
    alice.leave()
    bob.leave()
    assert.ok(politePc.closed && impolitePc.closed)
  })

  test('replaceTrack switches devices on every connection and announces the new state', async () => {
    FakePeerConnection.instances = []
    const mk = (kind: string, id: string) => ({ kind, id, enabled: true })
    const tracks = [mk('audio', 'mic-1')]
    const stream = {
      getTracks: () => [...tracks],
      getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
      getVideoTracks: () => tracks.filter(t => t.kind === 'video'),
      addTrack: (t: { kind: string, id: string, enabled: boolean }) => tracks.push(t),
      removeTrack: (t: unknown) => tracks.splice(tracks.indexOf(t as never), 1)
    } as unknown as MediaStream
    const alice = newCall({ owner: 'alice' })
    const bob = newCall({ owner: 'bob' })
    await alice.join('switch', { name: 'Alice', localStream: stream })
    const seen = waitFor(bob, 'participantJoined')
    const aliceSeesBob = waitFor(alice, 'participantJoined')
    await bob.join('switch', { name: 'Bob' }) // receive-only
    await Promise.all([seen, aliceSeesBob]) // both sides have their peer connection
    const pc = pcOf('alice')
    assert.equal(pc.tx.length, 1)

    // Same kind: the existing sender gets the new mic, no new transceiver.
    await alice.replaceTrack('audio', mk('audio', 'mic-2') as unknown as MediaStreamTrack)
    assert.deepEqual(pc.tx.map(t => (t.sender.track as { id: string }).id), ['mic-2'])
    assert.deepEqual(stream.getTracks().map(t => t.id), ['mic-2'])

    // Camera turned on later: added (renegotiation), and Bob is told Alice now sends video.
    const updated = waitFor(bob, 'participantUpdated', p => p.videoEnabled)
    await alice.replaceTrack('video', mk('video', 'cam-1') as unknown as MediaStreamTrack)
    assert.deepEqual(pc.tx.map(t => (t.sender.track as { id: string }).id), ['mic-2', 'cam-1'])
    assert.equal((await updated).videoEnabled, true)

    // Bob (receive-only so far) starts sending audio: his recvonly transceiver becomes sendrecv.
    const bobPc = pcOf('bob')
    const audioTx = bobPc.tx.find(t => t.receiver.track.kind === 'audio')!
    assert.equal(audioTx.direction, 'recvonly')
    await bob.replaceTrack('audio', mk('audio', 'bob-mic') as unknown as MediaStreamTrack)
    assert.equal(audioTx.direction, 'sendrecv')
    alice.leave()
    bob.leave()
  })

  test('mute state is announced to the others', async () => {
    const track = (kind: string) => ({ kind, enabled: true })
    const audio = track('audio')
    const video = track('video')
    const stream = {
      getTracks: () => [audio, video],
      getAudioTracks: () => [audio],
      getVideoTracks: () => [video]
    } as unknown as MediaStream

    const alice = newCall()
    const bob = newCall()
    const a = await alice.join('mute', { name: 'Alice', localStream: stream })
    assert.equal(a.self.audioEnabled && a.self.videoEnabled, true)

    const b = await bob.join('mute', { name: 'Bob' }) // receive-only: nothing to send
    assert.equal(b.self.audioEnabled || b.self.videoEnabled, false)
    assert.deepEqual(b.participants.map(p => [p.audioEnabled, p.videoEnabled]), [[true, true]])

    const selfUpdates: boolean[] = []
    alice.on('selfUpdated', s => selfUpdates.push(s.audioEnabled))
    const seen = waitFor(bob, 'participantUpdated', p => !p.audioEnabled)
    alice.setMicrophoneEnabled(false)
    assert.equal(audio.enabled, false)
    const muted = await seen
    assert.deepEqual([muted.name, muted.audioEnabled, muted.videoEnabled], ['Alice', false, true])
    assert.deepEqual(bob.participants[0]?.audioEnabled, false)

    alice.setMicrophoneEnabled(false) // unchanged -> no extra event
    assert.deepEqual(selfUpdates, [false])
    alice.leave()
    bob.leave()
  })

  test('sendMessage: to one participant and to the room, not to other rooms', async () => {
    const alice = newCall()
    const bob = newCall()
    const outsider = newCall()
    const log: [string, string, unknown][] = []
    for (const [name, call] of [['alice', alice], ['bob', bob], ['outsider', outsider]] as const) {
      call.on('message', (p, data) => log.push([name, p.name, data]))
    }
    await alice.join('messages', { name: 'Alice' })
    const aliceSeesBob = waitFor(alice, 'participantJoined')
    const { participants } = await bob.join('messages', { name: 'Bob' })
    await outsider.join('messages-elsewhere', { name: 'Outsider' })
    await aliceSeesBob

    bob.sendMessage({ cmd: 'torch', on: true }, { to: participants[0]!.id })
    alice.sendMessage('battery 80')
    await tick()
    assert.deepEqual(log.sort(), [['alice', 'Bob', { cmd: 'torch', on: true }], ['bob', 'Alice', 'battery 80']])
    ;[alice, bob, outsider].forEach(c => c.leave())
  })

  test('sendMessage: clear errors', async () => {
    const call = newCall()
    const code = (c: string) => (e: unknown) => e instanceof TurnixCallError && e.code === c
    assert.throws(() => call.sendMessage(1), code('invalid_state'))
    await call.join('message-errors', { name: 'Alice' })
    const errors: string[] = []
    call.on('error', e => errors.push(e.code))

    const circular: Record<string, unknown> = {}
    circular.self = circular
    assert.throws(() => call.sendMessage(circular), code('bad_message'))
    assert.throws(() => call.sendMessage(undefined), code('bad_message'))
    assert.throws(() => call.sendMessage('ä'.repeat(2048)), code('message_too_large'))
    call.sendMessage('x'.repeat(4094)) // exactly at the limit
    call.sendMessage(1, { to: 'ghost' })
    await tick()
    assert.deepEqual(errors, ['unknown_peer'])

    for (let i = 0; i < 40; i++) call.sendMessage(i)
    await tick(100)
    assert.ok(errors.filter(e => e === 'rate_limited').length >= 10)
    assert.equal(call.state, 'joined')
    call.leave()
    assert.throws(() => call.sendMessage(1), code('invalid_state'))
  })

  test('rejects join with a server error code', async () => {
    const call = newCall()
    await assert.rejects(call.join('Bad Room'), (e: unknown) => e instanceof TurnixCallError && e.code === 'invalid_room')
    assert.equal(call.state, 'idle')

    const one = newCall()
    const two = newCall()
    const three = newCall()
    await one.join('full')
    await two.join('full')
    await assert.rejects(three.join('full'), (e: unknown) => e instanceof TurnixCallError && e.code === 'room_full')
    one.leave()
    two.leave()
  })

  test('cannot join twice, can rejoin after leave', async () => {
    const call = newCall()
    await call.join('again')
    await assert.rejects(call.join('again'), (e: unknown) => e instanceof TurnixCallError && e.code === 'invalid_state')
    call.leave()
    await call.join('again')
    assert.equal(call.state, 'joined')
    call.leave()
  })

  test('fails cleanly when the server is unreachable', async () => {
    const call = new TurnixCall({ signalingUrl: 'ws://127.0.0.1:1/v1', createPeerConnection: fakeFactory })
    await assert.rejects(call.join('x'), (e: unknown) => e instanceof TurnixCallError && e.code === 'connection_failed')
    assert.equal(call.state, 'idle')
  })

  test('with reconnecting turned off, a lost signaling connection ends the call', async () => {
    const lonely = await startServer()
    const call = new TurnixCall({ signalingUrl: `ws://127.0.0.1:${lonely.port}/v1`, createPeerConnection: fakeFactory, reconnectTimeoutMs: 0 })
    await call.join('drop')
    const lost = new Promise<TurnixCallError>(resolve => call.on('error', resolve))
    await lonely.close()
    assert.equal((await lost).code, 'connection_lost')
    assert.equal(call.state, 'left')
  })
})

describe('TurnixCall with join tokens', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const token = (claims: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000)
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const input = `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64({
      iss: 'turnix', aud: 'turnix-signaling', iat: now, exp: now + 600,
      org: 1, prj: 1, room: { id: 'r-1', name: 'secure', max: 6 }, ...claims
    })}`
    return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  }
  let server: SignalingServer
  let signalingUrl: string

  before(async () => {
    server = await startServer({
      tokenPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      ice: { issue: async () => ({ iceServers: [{ urls: 'turn:eu.example:3478', username: 'turn-user', credential: 'p' }], credentialId: 'c1', expiresAt: null }) }
    })
    signalingUrl = `ws://127.0.0.1:${server.port}/v1`
  })
  after(() => server.close())

  test('roles: viewers are not connected to each other and send nothing', async () => {
    FakePeerConnection.instances = []
    const stream = () => {
      const tracks = ['audio', 'video'].map(kind => ({ kind, enabled: true }))
      return { getTracks: () => tracks, getAudioTracks: () => [tracks[0]], getVideoTracks: () => [tracks[1]], removeTrack() {}, addTrack() {} } as unknown as MediaStream
    }
    const enter = async (owner: string, claims: object) => {
      const call = new TurnixCall({ signalingUrl, createPeerConnection: ownedFactory(owner) })
      const { self } = await call.join('secure', { token: token({ room: { id: 'roles', name: 'secure', max: 6 }, ...claims }), localStream: stream() })
      return { call, self }
    }
    const pub = await enter('pub', {})
    const silent = await enter('silent', { role: 'viewer' })
    const talker = await enter('talker', { role: 'viewer', talk: true })
    await tick(50)
    try {
      assert.deepEqual([pub, silent, talker].map(x => [x.self.role, x.self.canTalk, x.self.audioEnabled, x.self.videoEnabled]),
        [['publisher', true, true, true], ['viewer', false, false, false], ['viewer', true, true, false]])
      assert.deepEqual(pub.call.participants.map(p => [p.role, p.canTalk]), [['viewer', false], ['viewer', true]])
      for (const v of [silent, talker]) assert.deepEqual(v.call.participants.map(p => [p.id, p.role]), [[pub.self.id, 'publisher']])
      const tx = (owner: string) => FakePeerConnection.instances.filter(p => p.owner === owner).map(p => p.tx.map(t => `${t.receiver.track.kind} ${t.direction}`))
      assert.deepEqual(tx('silent'), [['audio recvonly', 'video recvonly']], 'one connection, receives only')
      assert.deepEqual(tx('talker'), [['audio sendrecv']])
      assert.deepEqual(tx('pub'), [['audio sendonly', 'video sendonly'], ['audio sendrecv', 'video sendonly']], 'refuses what viewers may not send')

      // Tracks that arrive all the same are not passed on.
      const [toSilent, toTalker] = FakePeerConnection.instances.filter(p => p.owner === 'pub') as any[]
      const added: string[] = []
      const realStream = globalThis.MediaStream
      globalThis.MediaStream = class { addTrack(t: any) { added.push(t.kind) } } as any
      try {
        for (const kind of ['audio', 'video']) {
          toSilent.ontrack({ track: { kind }, streams: [{}] })
          toTalker.ontrack({ track: { kind }, streams: [{}] })
        }
      } finally {
        globalThis.MediaStream = realStream
      }
      assert.deepEqual(added, ['audio'])
      assert.deepEqual(pub.call.participants.map(p => !!p.stream), [false, true])

      // A viewer's app turning on the camera reaches nobody.
      await silent.call.replaceTrack('video', { kind: 'video', enabled: true } as MediaStreamTrack)
      assert.deepEqual(tx('silent'), [['audio recvonly', 'video recvonly']])
      assert.equal(silent.call.self!.videoEnabled, false)
    } finally {
      for (const x of [pub, silent, talker]) x.call.leave()
    }
  })

  test('joins with a token; user ids reach the others', async () => {
    const alice = new TurnixCall({ signalingUrl, createPeerConnection: fakeFactory })
    const bob = new TurnixCall({ signalingUrl, createPeerConnection: fakeFactory })
    const a = await alice.join('secure', { token: token({ sub: 'u_1', name: 'Alice' }) })
    assert.deepEqual([a.self.name, a.self.userId], ['Alice', 'u_1'])
    const b = await bob.join('secure', { name: 'Bob', token: token({ sub: 'u_2' }) })
    assert.deepEqual(b.participants.map(p => [p.name, p.userId]), [['Alice', 'u_1']])
    assert.equal(b.self.userId, 'u_2')
    alice.leave()
    bob.leave()
  })

  test('client-only mode: gets the token and the signaling URL with the public key', async () => {
    const realFetch = globalThis.fetch
    const requests: { url: string, body: Record<string, unknown> }[] = []
    let refuse = false
    globalThis.fetch = (async (url: string, init: { body: string }) => {
      requests.push({ url, body: JSON.parse(init.body) as Record<string, unknown> })
      if (url.endsWith('/invite') && !refuse) return new Response(JSON.stringify({ url: 'https://app.test/join/abc', expires_at: '2026-12-18T10:00:00Z' }))
      if (refuse) return new Response(JSON.stringify({ error: 'https://evil.example is not on the list' }), { status: 403 })
      return new Response(JSON.stringify({ token: token({ sub: 'guest-1', name: 'Alice' }), signaling_url: signalingUrl }), { status: 201 })
    }) as unknown as typeof fetch
    try {
      const call = new TurnixCall({ publicKey: 'tpk_test', apiUrl: 'http://api.test/api/v1/', createPeerConnection: fakeFactory })
      const joined = await call.join('secure', { name: 'Alice' })
      assert.equal(joined.self.name, 'Alice')
      assert.deepEqual(requests[0], { url: 'http://api.test/api/v1/callsdk/public/join', body: { key: 'tpk_test', room: 'secure', name: 'Alice' } })

      assert.deepEqual(await call.createInviteLink(), { url: 'https://app.test/join/abc', expiresAt: '2026-12-18T10:00:00Z' })
      assert.deepEqual(requests[1], { url: 'http://api.test/api/v1/callsdk/public/invite', body: { key: 'tpk_test', room: 'secure' } })
      refuse = true
      await assert.rejects(call.createInviteLink(), (err: unknown) =>
        err instanceof TurnixCallError && err.code === 'unauthorized' && /not on the list/.test(err.message))
      call.leave()
      await assert.rejects(call.createInviteLink(), (err: unknown) => err instanceof TurnixCallError && err.code === 'invalid_state')

      const refused = new TurnixCall({ publicKey: 'tpk_test', apiUrl: 'http://api.test/api/v1', createPeerConnection: fakeFactory })
      await assert.rejects(refused.join('secure', { name: 'Eve' }), (err: unknown) =>
        err instanceof TurnixCallError && err.code === 'unauthorized' && /not on the list/.test(err.message))
      assert.equal(refused.state, 'idle')

      await assert.rejects(new TurnixCall({ createPeerConnection: fakeFactory }).join('secure'), (err: unknown) =>
        err instanceof TurnixCallError && err.code === 'invalid_state')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('uses the TURN credentials issued on join, unless iceServers are set', async () => {
    FakePeerConnection.instances = []
    const alice = new TurnixCall({ signalingUrl, createPeerConnection: ownedFactory('alice') })
    const bob = new TurnixCall({ signalingUrl, createPeerConnection: ownedFactory('bob'), iceServers: [{ urls: 'stun:own.example' }] })
    await alice.join('secure', { token: token({ name: 'Alice' }) })
    const bobArrived = waitFor(alice, 'participantJoined')
    await bob.join('secure', { token: token({ name: 'Bob' }) })
    await bobArrived
    assert.deepEqual(pcOf('alice').config.iceServers, [{ urls: 'turn:eu.example:3478', username: 'turn-user', credential: 'p' }])
    assert.deepEqual(pcOf('bob').config.iceServers, [{ urls: 'stun:own.example' }])
    alice.leave()
    assert.deepEqual(alice.iceServers, [])
    bob.leave()
  })

  test('a join without TURN is visible: flag, and one warning', async () => {
    const answers: { iceServers: unknown[], credentialId: string | null, expiresAt: string | null }[] = []
    const stun = { urls: ['stun:stun.example'] }
    const turn = { urls: ['turn:a.example', 'turns:a.example'], username: 'u', credential: 'p' }
    const none = { iceServers: [], credentialId: null, expiresAt: null }
    const some = { iceServers: [stun, turn], credentialId: 'c', expiresAt: null }
    const s = await startServer({
      tokenPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      ice: { issue: async () => answers.shift() ?? null }
    })
    const url = `ws://127.0.0.1:${s.port}/v1`
    const join = async (options: Partial<TurnixCallOptions> = {}) => {
      const call = new TurnixCall({ signalingUrl: url, createPeerConnection: fakeFactory, ...options })
      const warnings: string[] = []
      call.on('warning', w => warnings.push(w.code))
      assert.equal(call.turnAvailable, false)
      const { turnAvailable } = await call.join('secure', { token: token({}) })
      assert.equal(call.turnAvailable, turnAvailable)
      call.leave()
      return [turnAvailable, ...warnings]
    }
    try {
      answers.push(some)
      assert.deepEqual(await join(), [true])
      answers.push(none)
      assert.deepEqual(await join(), [false, 'no_turn'])
      answers.push({ ...none, iceServers: [stun] })
      assert.deepEqual(await join(), [false, 'no_turn'])
      assert.deepEqual(await join(), [false, 'no_turn'], 'the backend did not answer')
      answers.push(some)
      assert.deepEqual(await join({ iceServers: [{ urls: 'stun:own.example' }] }).catch(e => e), [false, 'no_turn'])
      answers.push({ ...some, expiresAt: new Date(Date.now() - 1000).toISOString() })
      assert.deepEqual(await join(), [false, 'no_turn'], 'ran out')
    } finally {
      await s.close()
    }
  })

  test('a long call: credentials are renewed again and again, and the app is told when that fails', async () => {
    const realWebSocket = globalThis.WebSocket
    // The device's clock is wrong: the time at which the credentials run out looks long past.
    globalThis.WebSocket = class extends realWebSocket {
      override set onmessage(handler: ((event: MessageEvent) => void) | null) {
        super.onmessage = handler && (e => handler({ data: String(e.data).replace(/"iceExpiresAt":"[^"]+"/, '"iceExpiresAt":"2001-01-01T00:00:00.000Z"') } as MessageEvent))
      }

      override get onmessage() { return super.onmessage }
    }
    let issued = 0
    let works = true
    const s = await startServer({
      tokenPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      iceRenewMinMs: 0,
      ice: {
        issue: async () => works
          ? { iceServers: [{ urls: ['turn:a.example'], username: `u${++issued}`, credential: 'p' }], credentialId: null, expiresAt: new Date(Date.now() + 1900).toISOString() } // sent as 2 s; 1 s would run out just as the SDK renews (its shortest wait)
          : null
      }
    })
    const configs: string[] = []
    const call = new TurnixCall({ signalingUrl: `ws://127.0.0.1:${s.port}/v1`, iceTransportPolicy: 'relay', createPeerConnection: (config) => {
      const pc = new FakePeerConnection(config) as unknown as RTCPeerConnection
      pc.getConfiguration = () => config
      pc.setConfiguration = (c) => { configs.push(`${c!.iceTransportPolicy} ${c!.iceServers![0]!.username}`) }
      return pc
    } })
    const other = new TurnixCall({ signalingUrl: `ws://127.0.0.1:${s.port}/v1`, createPeerConnection: fakeFactory, iceServers: [{ urls: 'turn:own' }] })
    const warnings: string[] = []
    call.on('warning', w => warnings.push(w.code))
    try {
      assert.equal((await call.join('secure', { token: token({}) })).turnAvailable, true, 'in spite of the clock')
      await other.join('secure', { token: token({}) })
      await tick(6500)
      assert.ok(configs.length >= 3, `${configs.length} renewals`)
      assert.ok(configs.every(c => c.startsWith('relay u')), 'running connections get the new credentials, and stay relayed')
      assert.equal(new Set(configs).size, configs.length)
      assert.equal(call.turnAvailable, true)
      assert.deepEqual(warnings, [])

      works = false
      await tick(3500)
      assert.deepEqual(warnings, ['no_turn'])
      assert.equal(call.turnAvailable, false)

      works = true
      await tick(1600)
      assert.equal(call.turnAvailable, true, 'it keeps trying')
      works = false
      await tick(3500)
      assert.deepEqual(warnings, ['no_turn', 'no_turn'])
    } finally {
      globalThis.WebSocket = realWebSocket
      call.leave()
      other.leave()
      await s.close()
    }
  })

  test('rejects joins without a valid token', async () => {
    const call = new TurnixCall({ signalingUrl, createPeerConnection: fakeFactory })
    await assert.rejects(call.join('secure'), (e: unknown) => e instanceof TurnixCallError && e.code === 'unauthorized')
    await assert.rejects(call.join('other', { token: token({}) }), (e: unknown) => e instanceof TurnixCallError && e.code === 'unauthorized')
    assert.equal(call.state, 'idle')
  })
})

describe('errors', () => {
  test('retryable: by code, and for a lost connection by what stopped it', () => {
    assert.equal(new TurnixCallError('connection_failed', '').retryable, true)
    assert.equal(new TurnixCallError('room_full', '').retryable, false)
    const lost = (cause?: TurnixCallErrorCode) => new TurnixCallError('connection_lost', '', cause && { cause: new TurnixCallError(cause, '') }).retryable
    assert.deepEqual([lost(), lost('connection_failed'), lost('unauthorized'), lost('room_full')], [true, true, false, false])
  })

  test('the README explains every code', async () => {
    const readme = await (await import('node:fs/promises')).readFile(new URL('../README.md', import.meta.url), 'utf8')
    const rows = readme.slice(readme.indexOf('## Errors'), readme.indexOf('## Reconnecting')).split('\n').filter(l => l.startsWith('| `')).map(l => l.split('|')[1]!)
    for (const code of Object.keys(RETRYABLE)) assert.ok(rows.some(r => r.includes(`\`${code}\``)), code)
  })
})

describe('connectionPath', () => {
  const report = (stats: Record<string, unknown>[]) => new Map(stats.map(s => [s.id, s])) as unknown as RTCStatsReport

  test('Chrome: selected pair from the transport, relay with TLS to TURN', () => {
    assert.deepEqual(connectionPath(report([
      { id: 'T', type: 'transport', selectedCandidatePairId: 'P2' },
      { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1' },
      { id: 'P2', type: 'candidate-pair', localCandidateId: 'L2', remoteCandidateId: 'R1', currentRoundTripTime: 0.012 },
      { id: 'L1', type: 'local-candidate', candidateType: 'host', protocol: 'udp' },
      { id: 'L2', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tls' },
      { id: 'R1', type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }
    ])), { route: 'relay', localCandidate: 'relay', remoteCandidate: 'host', protocol: 'udp', relayProtocol: 'tls', rttMs: 12 })
  })

  test('Firefox: selected flag on the pair, direct', () => {
    assert.deepEqual(connectionPath(report([
      { id: 'P1', type: 'candidate-pair', selected: true, nominated: true, state: 'succeeded', localCandidateId: 'L', remoteCandidateId: 'R' },
      { id: 'L', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp' },
      { id: 'R', type: 'remote-candidate', candidateType: 'prflx', protocol: 'udp' }
    ])), { route: 'direct', localCandidate: 'srflx', remoteCandidate: 'prflx', protocol: 'udp', relayProtocol: null, rttMs: null })
  })

  test('no selected pair yet', () => {
    assert.equal(connectionPath(report([{ id: 'T', type: 'transport' }])), null)
  })
})
