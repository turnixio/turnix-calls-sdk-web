/**
 * Relayed calls that run for hours: real Chromium, the real signaling server, a real TURN
 * server. Checks that audio and video never stop and that TURN credentials are renewed.
 *
 *   npm run build && HOURS=4 TURN_HOST=192.168.0.10:3478 TURN_SECRET=… node test/e2e/long-call.e2e.ts
 *
 * TURN server: coturn with `use-auth-secret` and TURN_SECRET, or the Turnix fork with TURN_DB
 * (a Postgres URL of a TEST database, never a real one; credentials go into turn.credentials with
 * TURN_REALM; needs `psql`). TURN_HOST must not be 127.0.0.1: browsers leave that out.
 *
 * Rooms, two people each, all media relayed:
 *   untouched   credentials live 1 hour, as in production. Nothing is ever restarted: does a
 *               running relay outlive its credentials?
 *   hourly      credentials live 1 hour. Every DISTURB_MIN minutes one side restarts ICE (as after
 *               a network change) and a third person joins for a moment: both need valid credentials.
 *   fast        as `hourly`, with credentials that live 60 seconds: many more than 48 renewals.
 * The signaling server restarts once, after 3/4 of the time.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { promisify } from 'node:util'
import { chromium, type Page } from 'playwright-core'
import { MemoryEventSink } from '../../../turnix-signaling-server/src/events.ts'
import type { IceResult } from '../../../turnix-signaling-server/src/ice.ts'
import { startServer, type SignalingServer } from '../../../turnix-signaling-server/src/server.ts'
import { serveExamples } from '../../scripts/serve-examples.ts'

const minutes = Number(process.env.HOURS ?? 4) * 60
const disturbMin = Number(process.env.DISTURB_MIN ?? 10)
const host = process.env.TURN_HOST!
const realm = process.env.TURN_REALM ?? 'test'
assert.ok(host && (process.env.TURN_SECRET || process.env.TURN_DB), 'set TURN_HOST and TURN_SECRET or TURN_DB')
const LIFETIMES: Record<string, number> = { untouched: 3600, hourly: 3600, fast: 60 }
const started = Date.now()
const log = (line: string) => console.log(`${new Date().toISOString()} +${((Date.now() - started) / 60_000).toFixed(1)}min ${line}`)
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---- TURN credentials and join tokens -----------------------------------------

const issued: Record<string, number> = {}
async function issue(room: string): Promise<IceResult> {
  const seconds = LIFETIMES[room]!
  const expires = Math.floor(Date.now() / 1000) + seconds
  let username: string, credential: string
  if (process.env.TURN_DB) {
    username = randomUUID()
    credential = randomBytes(16).toString('hex')
    const key = createHash('md5').update(`${username}:${realm}:${credential}`).digest('hex')
    await promisify(execFile)('psql', [process.env.TURN_DB, '-qc',
      `INSERT INTO turn.credentials (id, realm, hmackey, expire_at) VALUES ('${username}', '${realm}', '${key}', to_timestamp(${expires}))`])
  } else {
    username = `${expires}:${randomUUID().slice(0, 8)}`
    credential = createHmac('sha1', process.env.TURN_SECRET!).update(username).digest('base64')
  }
  issued[room] = (issued[room] ?? 0) + 1
  return { iceServers: [{ urls: [`turn:${host}?transport=udp`], username, credential }], credentialId: null, expiresAt: new Date(expires * 1000).toISOString() }
}

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
function token(room: string): string {
  const now = Math.floor(Date.now() / 1000)
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = `${b64({ alg: 'ES256' })}.${b64({ iss: 'turnix', aud: 'turnix-signaling', iat: now, exp: now + 600, org: 1, prj: 1, room: { id: room, name: room, max: 6 } })}`
  return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

const sink = new MemoryEventSink()
const startSignaling = (port: number) => startServer({
  port, events: sink, iceRenewMinMs: 5000,
  tokenPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  ice: { issue: req => issue(req.roomId) }
})
let signaling: SignalingServer = await startSignaling(0)
const web = await serveExamples(0)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']
})
const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
await context.exposeFunction('getToken', token)

// ---- one person in a call -----------------------------------------------------

async function open(room: string, name: string): Promise<Page> {
  const page = await context.newPage()
  page.on('pageerror', e => log(`PAGE ERROR ${room}/${name}: ${e.message}`))
  await page.goto(`http://127.0.0.1:${web.port}/examples/basic/`)
  await page.evaluate(async ({ url, room, name }) => {
    const w = window as any
    const { TurnixCall } = await import('/dist/index.js' as string)
    const localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 320, height: 240, frameRate: 10 } })
    w.s = { gap: 0, frames: 0, states: [], warnings: [], errors: [], reports: 0 }
    w.pcs = []
    const call = w.call = new TurnixCall({
      signalingUrl: url, iceTransportPolicy: 'relay', reconnectTimeoutMs: Infinity,
      tokenProvider: async () => ({ token: await w.getToken(room) }),
      createPeerConnection: (c: RTCConfiguration) => { const pc = new RTCPeerConnection(c); w.pcs.push(pc); return pc }
    })
    call.on('stateChanged', (s: string) => w.s.states.push(s))
    call.on('warning', (e: any) => w.s.warnings.push(e.code))
    call.on('error', (e: any) => w.s.errors.push(`${e.code}: ${e.message}`))
    const videos = new Map<string, HTMLVideoElement>()
    // The first other person's video is watched for pauses (the third person comes and goes).
    let watched: string | undefined
    const show = (p: any) => {
      let v = videos.get(p.id)
      if (!v) {
        v = Object.assign(document.createElement('video'), { autoplay: true, playsInline: true, muted: true })
        document.body.append(v)
        videos.set(p.id, v)
      }
      if (p.stream && v.srcObject !== p.stream) v.srcObject = p.stream
      if (p.stream && !watched) {
        watched = p.id
        let last = 0
        const frame = () => {
          w.s.frames++
          last = performance.now()
          v!.requestVideoFrameCallback(() => { w.s.gap = Math.max(w.s.gap, performance.now() - last); frame() })
        }
        v.requestVideoFrameCallback(frame)
        setInterval(() => { if (last) w.s.gap = Math.max(w.s.gap, performance.now() - last) }, 200)
      }
    }
    call.on('participantJoined', show)
    call.on('participantUpdated', show)
    call.on('participantLeft', (p: any) => { videos.get(p.id)?.remove(); videos.delete(p.id) })
    const joined = await call.join(room, { name, localStream })
    joined.participants.forEach(show)
  }, { url: `ws://127.0.0.1:${signaling.port}/v1`, room, name })
  return page
}

const connected = (page: Page, people: number) => page.waitForFunction(
  n => (window as any).call.participants.filter((p: any) => p.connectionState === 'connected').length === n, people, { timeout: 45_000 })

/** What happened since the last look. */
async function look(page: Page) {
  return page.evaluate(async () => {
    const w = window as any
    const s = { ...w.s }
    Object.assign(w.s, { gap: 0, frames: 0 })
    const call = w.call
    const pair: Record<string, number> = {}
    for (const pc of w.pcs.filter((p: RTCPeerConnection) => p.connectionState === 'connected')) {
      const stats = await pc.getStats()
      for (const x of stats.values()) {
        if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') {
          const t = stats.get(x.localCandidateId)?.candidateType
          pair[t] = (pair[t] ?? 0) + 1
        }
      }
    }
    return { ...s, state: call.state, turn: call.turnAvailable, people: call.participants.map((p: any) => p.connectionState), routes: call.participants.map((p: any) => p.route), pair }
  })
}

// ---- the test -------------------------------------------------------------------

const problems: string[] = []
const problem = (text: string) => { problems.push(text); log(`PROBLEM ${text}`) }
const rooms: Record<string, Page[]> = {}
const worst: Record<string, number> = {}
let disturbances = 0, checks = 0, signalingRestarts = 0

for (const room of Object.keys(LIFETIMES)) {
  rooms[room] = [await open(room, 'A'), await open(room, 'B')]
  for (const p of rooms[room]) await connected(p, 1)
}
await pause(3000)
for (const pages of Object.values(rooms)) for (const p of pages) await look(p) // the start does not count
log(`started: ${Object.keys(rooms).join(', ')}, ${minutes} minutes`)

async function check(expectPause = false) {
  checks++
  for (const [room, pages] of Object.entries(rooms)) {
    for (const [i, page] of pages.entries()) {
      const who = `${room}/${'AB'[i]}`
      const s = await look(page)
      if (!expectPause || room === 'untouched') worst[room] = Math.max(worst[room] ?? 0, s.gap)
      if (s.state !== 'joined') problem(`${who} is ${s.state}`)
      if (!s.turn) problem(`${who} has no TURN`)
      if (s.people.join() !== 'connected') problem(`${who} sees ${s.people.join() || 'nobody'}`)
      if (s.routes.join() !== 'relay' || Object.keys(s.pair).join() !== 'relay') problem(`${who} is not relayed: ${s.routes.join()} ${JSON.stringify(s.pair)}`)
      if (s.frames < 20 || (s.gap > 3000 && !(expectPause && room !== 'untouched'))) problem(`${who}: ${s.frames} frames, pause of ${Math.round(s.gap)} ms`)
      if (s.warnings.length || s.errors.length) problem(`${who}: ${[...s.warnings, ...s.errors].join('; ')}`)
    }
  }
}

async function disturb(room: string) {
  const [a] = rooms[room]!
  // A new ICE negotiation needs a new relay on both sides, so credentials that are valid now.
  const before = await a!.evaluate(() => (window as any).pcs[0].localDescription.sdp.match(/a=ice-ufrag:(\S+)/)[1])
  await a!.evaluate(() => (window as any).pcs[0].restartIce())
  await a!.waitForFunction(u => {
    const pc = (window as any).pcs[0] as RTCPeerConnection
    return pc.signalingState === 'stable' && !pc.localDescription!.sdp.includes(`a=ice-ufrag:${u}\r`) && ['connected', 'completed'].includes(pc.iceConnectionState)
  }, before, { timeout: 30_000 }).catch(() => problem(`${room}: ICE restart did not connect`))
  const third = await open(room, 'C')
  await connected(third, 2).catch(() => problem(`${room}: a third person could not connect to both`))
  await third.evaluate(() => (window as any).call.leave())
  await third.close()
  for (const p of rooms[room]!) await connected(p, 1).catch(() => problem(`${room}: not back to two people`))
  disturbances++
}

try {
  let nextDisturb = Date.now() + disturbMin * 60_000
  let nextReport = 0
  while (Date.now() - started < minutes * 60_000) {
    await pause(30_000)
    await check()
    if (!signalingRestarts && Date.now() - started > minutes * 45_000) {
      const { port } = signaling
      await signaling.close()
      await pause(3000)
      signaling = await startSignaling(port)
      signalingRestarts++
      await pause(15_000)
      log('signaling server restarted')
      await Promise.all(Object.values(rooms).flat().map(p => p.waitForFunction(() => (window as any).call.state === 'joined', null, { timeout: 30_000 })))
      for (const p of Object.values(rooms).flat()) {
        // States are only interesting here: everybody must have gone through this once.
        const states = await p.evaluate(() => (window as any).s.states.join())
        if (!/joined,reconnecting,joined$/.test(states)) problem(`states ${states}`)
      }
    } else if (Date.now() >= nextDisturb) {
      nextDisturb += disturbMin * 60_000
      for (const room of ['hourly', 'fast']) await disturb(room).catch(e => problem(`${room}: ${(e as Error).message.split('\n')[0]}`))
      await pause(10_000)
      await check(true)
    }
    if (Date.now() >= nextReport) {
      nextReport = Date.now() + 10 * 60_000
      log(`credentials ${JSON.stringify(issued)}, longest pause ms ${JSON.stringify(Object.fromEntries(Object.entries(worst).map(([k, v]) => [k, Math.round(v)])))}, ${disturbances} disturbances, ${problems.length} problems`)
    }
  }
} catch (e) {
  problem(`the test itself failed: ${(e as Error).stack}`)
} finally {
  const noTurn = sink.events.filter(e => e.type === 'turn_unavailable').length
  if (noTurn) problems.push(`${noTurn} turn_unavailable events`)
  log(`RESULT ${JSON.stringify({ minutes: Math.round((Date.now() - started) / 60_000), checks, credentialsIssued: issued, longestVideoPauseMs: worst, disturbances, signalingRestarts, problems })}`)
  await browser.close()
  await signaling.close()
  web.server.close()
}
process.exit(problems.length ? 1 : 0)
