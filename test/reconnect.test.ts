/** Losing the signaling connection and getting back, against the real signaling server. */
import assert from 'node:assert/strict'
import { createServer, connect, type Socket, type AddressInfo } from 'node:net'
import { generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, describe, test } from 'node:test'
import { startServer, type ServerOptions, type SignalingServer } from '../../turnix-signaling-server/src/server.ts'
import { TurnixCall, TurnixCallError, type TurnixCallOptions } from '../src/index.ts'
import { SignalingClient } from '../src/signaling.ts'

let nextPc = 0

/** Just enough of a peer connection; the SDP carries a fingerprint, like the real one. */
class FakePeerConnection {
  static all: FakePeerConnection[] = []
  readonly id = ++nextPc
  owner: string
  signalingState = 'stable'
  connectionState = 'new'
  iceConnectionState = 'new'
  localDescription: { type: string, sdp: string, toJSON(): unknown } | null = null
  remoteDescription: { type: string, sdp: string } | null = null
  closed = false
  restarts = 0
  onnegotiationneeded?: () => void
  onconnectionstatechange?: () => void

  constructor(owner: string) {
    this.owner = owner
    FakePeerConnection.all.push(this)
    setTimeout(() => this.onnegotiationneeded?.())
  }

  static open(owner: string) { return this.all.filter(p => p.owner === owner && !p.closed) }
  addTransceiver() {}
  getTransceivers() { return [] }
  async setLocalDescription() {
    const type = this.signalingState === 'have-remote-offer' ? 'answer' : 'offer'
    this.signalingState = type === 'offer' ? 'have-local-offer' : 'stable'
    const d = { type, sdp: `v=0\r\na=fingerprint:sha-256 ${this.id}\r\n` }
    this.localDescription = { ...d, toJSON: () => d }
    if (type === 'answer') this.#connected()
  }

  async setRemoteDescription(d: { type: string, sdp: string }) {
    this.remoteDescription = d
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'
    if (d.type === 'answer') this.#connected()
  }

  #connected() { this.set('connected') }
  set(state: string) {
    this.connectionState = state
    this.onconnectionstatechange?.()
  }

  async addIceCandidate() {}
  restartIce() { this.restarts++; this.onnegotiationneeded?.() }
  async getStats() { return new Map() }
  getConfiguration() { return {} }
  setConfiguration() {}
  close() { this.closed = true }
  /** The fake's own certificate and the one it talks to. */
  get pair() { return [this.id, Number(/sha-256 (\d+)/.exec(this.remoteDescription?.sdp ?? '')?.[1])] }
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await pause(10)
  }
}

/** A network cable to the signaling server that can be unplugged. */
async function cable(target: () => number) {
  const sockets = new Set<Socket>()
  let plugged = true
  const proxy = createServer((socket) => {
    if (!plugged) return socket.destroy()
    const out = connect(target(), '127.0.0.1')
    for (const s of [socket, out]) {
      sockets.add(s)
      s.on('error', () => {})
      s.on('close', () => { sockets.delete(s); socket.destroy(); out.destroy() })
    }
    socket.pipe(out).pipe(socket)
  })
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
  return {
    url: `ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1`,
    unplug() { plugged = false; sockets.forEach(s => s.destroy()) },
    plugIn() { plugged = true },
    close() { this.unplug(); proxy.close() }
  }
}

describe('reconnect', () => {
  const cleanup: (() => unknown)[] = []
  afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f()
    FakePeerConnection.all = []
  })
  const start = async (options: ServerOptions = {}) => {
    const server = await startServer(options)
    cleanup.push(() => server.close())
    return server
  }
  const urlOf = (server: SignalingServer) => `ws://127.0.0.1:${server.port}/v1`
  const member = (owner: string, options: TurnixCallOptions) => {
    const call = new TurnixCall({ createPeerConnection: () => new FakePeerConnection(owner) as unknown as RTCPeerConnection, ...options })
    cleanup.push(() => call.leave())
    const log: string[] = []
    call.on('stateChanged', s => log.push(s))
    call.on('participantJoined', p => log.push(`+${p.name}`))
    call.on('participantLeft', p => log.push(`-${p.name}`))
    call.on('error', e => log.push(`!${e.code}`))
    return { call, log }
  }
  const connected = (owner: string, n: number) => FakePeerConnection.open(owner).filter(p => p.connectionState === 'connected').length === n

  test('a restart of the signaling server brings everybody back, on the same peer connections', async () => {
    let server = await start()
    const people = ['a', 'b', 'c'].map(n => ({ n, ...member(n, { signalingUrl: urlOf(server) }) }))
    for (const p of people) await p.call.join('r', { name: p.n })
    await until(() => people.every(p => connected(p.n, 2)))
    const before = FakePeerConnection.all.map(p => p.id)
    const ids = people.map(p => p.call.self!.id)
    people.forEach(p => p.log.splice(0))

    const port = server.port
    await server.close()
    await until(() => people.every(p => p.call.state === 'reconnecting'))
    assert.equal(people[0]!.call.participants.length, 2, 'the others stay in the list')
    assert.throws(() => people[0]!.call.sendMessage('x'), (e: unknown) => e instanceof TurnixCallError && e.code === 'connection_lost')
    server = await start({ port })
    await until(() => people.every(p => p.call.state === 'joined'))
    await pause(150)

    assert.deepEqual(people.map(p => p.call.self!.id), ids)
    for (const p of people) assert.deepEqual(p.log, ['reconnecting', 'joined'])
    assert.deepEqual(FakePeerConnection.all.map(p => p.id), before)
    assert.ok(FakePeerConnection.all.every(p => !p.closed && p.restarts === 0))
    assert.deepEqual({ ...server.rooms.stats() }, { rooms: 1, peers: 3 })

    const got = new Promise(r => people[1]!.call.on('message', (_, data) => r(data)))
    people[0]!.call.sendMessage('hello again')
    assert.equal(await got, 'hello again')
  })

  test('a short network failure: the others notice nothing, changes made meanwhile arrive', async () => {
    const server = await start()
    const net = await cable(() => server.port)
    cleanup.push(() => net.close())
    const a = member('a', { signalingUrl: net.url })
    const b = member('b', { signalingUrl: urlOf(server) })
    await a.call.join('r', { name: 'a' })
    await b.call.join('r', { name: 'b' })
    await until(() => connected('a', 1) && connected('b', 1))
    b.log.splice(0)
    net.unplug()
    await until(() => a.call.state === 'reconnecting')
    const c = member('c', { signalingUrl: urlOf(server) })
    await c.call.join('r', { name: 'c' })
    net.plugIn()
    await until(() => a.call.state === 'joined' && connected('a', 2) && connected('c', 2))
    assert.deepEqual(b.log, ['+c'])
    assert.equal(FakePeerConnection.all.filter(p => p.closed).length, 0)
  })

  test('away for longer than the server waits: everybody gets new connections', async () => {
    const server = await start({ reconnectGraceMs: 50 })
    const net = await cable(() => server.port)
    cleanup.push(() => net.close())
    const a = member('a', { signalingUrl: net.url })
    const b = member('b', { signalingUrl: urlOf(server) })
    await a.call.join('r', { name: 'a' })
    await b.call.join('r', { name: 'b' })
    await until(() => connected('a', 1) && connected('b', 1))
    net.unplug()
    await until(() => b.log.includes('-a'))
    net.plugIn()
    await until(() => a.call.state === 'joined' && connected('a', 1) && connected('b', 1))
    const [pa] = FakePeerConnection.open('a')
    const [pb] = FakePeerConnection.open('b')
    assert.deepEqual(pa!.pair, [pb!.id, pa!.id].reverse())
    assert.deepEqual(pb!.pair, [pb!.id, pa!.id])
    assert.equal(a.log.includes('-b'), false)
  })

  test('connections that do not match any more are made again', async () => {
    // Both ways round: who makes the first offer depends on the random ids.
    for (let i = 0; i < 6; i++) {
      let server = await start()
      const a = member(`a${i}`, { signalingUrl: urlOf(server) })
      const b = member(`b${i}`, { signalingUrl: urlOf(server) })
      await a.call.join('r', { name: 'a' })
      await b.call.join('r', { name: 'b' })
      await until(() => connected(`a${i}`, 1) && connected(`b${i}`, 1))
      const port = server.port
      await server.close()
      await until(() => a.call.state === 'reconnecting' && b.call.state === 'reconnecting')
      // b's connection breaks meanwhile.
      FakePeerConnection.open(`b${i}`)[0]!.set('disconnected')
      FakePeerConnection.open(`a${i}`)[0]!.set('disconnected')
      server = await start({ port })
      await until(() => connected(`a${i}`, 1) && connected(`b${i}`, 1), 9000)
    }
  })

  test('somebody who does not come back is removed once the connection to them is dead', async () => {
    let server = await start()
    const a = member('a', { signalingUrl: urlOf(server) })
    const b = member('b', { signalingUrl: urlOf(server), reconnectTimeoutMs: 0 })
    await a.call.join('r', { name: 'a' })
    await b.call.join('r', { name: 'b' })
    await until(() => connected('a', 1))
    const port = server.port
    await server.close()
    await until(() => a.call.state === 'reconnecting')
    server = await start({ port })
    await until(() => a.call.state === 'joined')
    assert.equal(a.call.participants.length, 1)
    FakePeerConnection.open('a')[0]!.set('failed')
    assert.equal(a.call.participants.length, 0)
    assert.ok(a.log.includes('-b'))
  })

  test('leave() while reconnecting ends it', async () => {
    const server = await start()
    const a = member('a', { signalingUrl: urlOf(server) })
    await a.call.join('r')
    await server.close()
    await until(() => a.call.state === 'reconnecting')
    a.call.leave()
    await pause(900)
    assert.deepEqual(a.log, ['connecting', 'joined', 'reconnecting', 'left'])
  })

  test('gives up after reconnectTimeoutMs', async () => {
    const server = await start()
    const a = member('a', { signalingUrl: urlOf(server), reconnectTimeoutMs: 300 })
    await a.call.join('r')
    await server.close()
    await until(() => a.call.state === 'left')
    assert.deepEqual(a.log.slice(2), ['reconnecting', 'left', '!connection_lost'])
  })

  describe('with join tokens', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const tokenPublicKey = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    let made = 0
    const token = (max = 6, exp = 600) => {
      const now = Math.floor(Date.now() / 1000)
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
      const input = `${b64({ alg: 'ES256' })}.${b64({ iss: 'turnix', aud: 'turnix-signaling', iat: now, exp: now + exp, jti: String(++made), org: 1, prj: 1, room: { id: 'r-1', name: 'r', max } })}`
      return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
    }

    test('tokenProvider is asked for the first join and every rejoin; its failures are retried', async () => {
      let server = await start({ tokenPublicKey })
      let asked = 0
      const a = member('a', { tokenProvider: async () => {
        if (++asked === 2) throw new Error('backend is restarting too')
        return { token: token(), signaling_url: urlOf(server) }
      } })
      await a.call.join('r')
      assert.equal(asked, 1)
      const port = server.port
      await server.close()
      await until(() => a.call.state === 'reconnecting')
      server = await start({ port, tokenPublicKey })
      await until(() => a.call.state === 'joined')
      assert.equal(asked, 3)
    })

    const outcome = async (second: () => Promise<{ token: string }>, prepare?: (url: string) => Promise<unknown>) => {
      let server = await start({ tokenPublicKey })
      let asked = 0
      const a = member('a', { signalingUrl: urlOf(server), tokenProvider: () => ++asked === 1 ? Promise.resolve({ token: token() }) : second() })
      await a.call.join('r')
      const error = new Promise<TurnixCallError>(r => a.call.on('error', r))
      const port = server.port
      await server.close()
      server = await start({ port, tokenPublicKey })
      await prepare?.(urlOf(server))
      const e = await error
      await pause(700)
      assert.equal(a.call.state, 'left')
      assert.equal(asked, 2, 'not tried again')
      return [e.code, (e.cause as TurnixCallError).code]
    }

    test('unauthorized is final', async () => {
      assert.deepEqual(await outcome(async () => ({ token: token(6, -600) })), ['connection_lost', 'unauthorized'])
      assert.deepEqual(await outcome(async () => { throw new TurnixCallError('unauthorized', 'signed out') }), ['connection_lost', 'unauthorized'])
    })

    test('room_full is final', async () => {
      const codes = await outcome(async () => ({ token: token(1) }), async (url) => {
        await member('other', { signalingUrl: url }).call.join('r', { token: token(1) })
      })
      assert.deepEqual(codes, ['connection_lost', 'room_full'])
    })
  })

  test('a connection that went silent counts as lost', async () => {
    const server = await start()
    let frozen = false
    const proxy = createServer((socket) => {
      const out = connect(server.port, '127.0.0.1')
      for (const s of [socket, out]) s.on('error', () => {})
      socket.on('data', (d) => { if (!frozen) out.write(d) })
      out.on('data', (d) => { if (!frozen) socket.write(d) })
      cleanup.push(() => { socket.destroy(); out.destroy() })
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    cleanup.push(() => { proxy.close() })
    const client = new SignalingClient(`ws://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1`, 60)
    let closed = false
    client.on('close', () => { closed = true })
    await client.connect()
    await pause(300)
    assert.equal(closed, false)
    frozen = true
    await until(() => closed, 500)
  })
})
