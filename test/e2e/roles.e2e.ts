/**
 * Roles in real Chromium, with real WebRTC: viewers have no connection to each other, and a
 * modified client with a viewer's token gets nothing through.
 *
 *   npm run test:e2e:roles        (CHROMIUM_PATH as in call.e2e.ts)
 *
 * The modified client believes it is a publisher: it sends camera and microphone, and ignores it
 * when the other side refuses them, so its packets really are on the way.
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { chromium, type Page } from 'playwright-core'
import { startServer } from '../../../turnix-signaling-server/src/server.ts'
import { serveExamples } from '../../scripts/serve-examples.ts'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
function token(room: string, claims: object): string {
  const now = Math.floor(Date.now() / 1000)
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = `${b64({ alg: 'ES256' })}.${b64({ iss: 'turnix', aud: 'turnix-signaling', iat: now, exp: now + 600, org: 1, prj: 1, room: { id: room, name: room, max: 6 }, ...claims })}`
  return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

const signaling = await startServer({ tokenPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const web = await serveExamples(0)
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })
const context = await browser.newContext({ permissions: ['camera', 'microphone'] })

/**
 * normal      our SDK as it is
 * modified    see above
 * oldSdk      knows nothing about roles
 * noServer    gets the viewer's SDP as if the server had not touched it
 */
type Kind = 'normal' | 'modified' | 'oldSdk' | 'noServer'

async function open(room: string, claims: object, kind: Kind = 'normal'): Promise<Page> {
  const page = await context.newPage()
  page.on('pageerror', e => console.log('PAGE ERROR', room, e.message))
  await page.goto(`http://127.0.0.1:${web.port}/examples/basic/`)
  await page.evaluate(async ({ url, room, token, kind }) => {
    const change = (text: string): string => {
      if (kind === 'modified') text = text.replaceAll('a=sendonly', 'a=sendrecv')
      if (kind === 'noServer') text = text.replaceAll('a=recvonly', 'a=sendrecv')
      if (kind === 'modified' || kind === 'oldSdk') text = text.replaceAll(/,"role":"viewer","canTalk":(true|false)/g, '')
      return text
    }
    const Real = window.WebSocket
    window.WebSocket = class extends Real {
      set onmessage(handler: ((e: MessageEvent) => void) | null) {
        super.onmessage = handler && ((e: MessageEvent) => handler({ data: change(String(e.data)) } as MessageEvent))
      }
    }
    const { TurnixCall } = await import('/dist/index.js' as string)
    const localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 320, height: 240 } })
    const w = window as any
    w.pcs = []
    const call = w.call = new TurnixCall({ signalingUrl: url, createPeerConnection: (c: RTCConfiguration) => { const pc = new RTCPeerConnection(c); w.pcs.push(pc); return pc } })
    const show = (p: any) => {
      if (!p.stream) return
      const v = w[`video_${p.id}`] ??= Object.assign(document.createElement('video'), { autoplay: true })
      if (v.srcObject !== p.stream) v.srcObject = p.stream
    }
    call.on('participantUpdated', show)
    await call.join(room, { token, localStream })
  }, { url: `ws://127.0.0.1:${signaling.port}/v1`, room, token: token(room, claims), kind })
  return page
}

const look = (page: Page) => page.evaluate(async () => {
  const w = window as any
  const media = { packets: { audio: 0, video: 0 }, frames: 0, sent: { audio: 0, video: 0 }, sound: 0 }
  for (const pc of w.pcs) {
    for (const x of (await pc.getStats()).values()) {
      if (x.type === 'inbound-rtp') {
        media.packets[x.kind as 'audio'] += x.packetsReceived
        media.frames += x.framesDecoded ?? 0
        media.sound += x.totalAudioEnergy ?? 0
      }
      if (x.type === 'outbound-rtp') media.sent[x.kind as 'audio'] += x.packetsSent
    }
  }
  return {
    ...media,
    connections: w.pcs.length as number,
    connected: w.pcs.filter((p: RTCPeerConnection) => p.connectionState === 'connected').length as number,
    people: w.call.participants.map((p: any) => ({ role: p.role, canTalk: p.canTalk, audio: p.audioEnabled, video: p.videoEnabled, tracks: p.stream?.getTracks().map((t: any) => t.kind).sort() ?? [], width: w[`video_${p.id}`]?.videoWidth ?? 0 })) as any[]
  }
})
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
const VIEWER = { role: 'viewer' }, TALKER = { role: 'viewer', talk: true }

try {
  const honest = [await open('honest', {}), await open('honest', VIEWER), await open('honest', TALKER), await open('honest', VIEWER)]
  await pause(6000)

  const [pub, silent, talker, silent2] = await Promise.all(honest.map(look)) as [any, any, any, any]
  console.log('honest room:', JSON.stringify({ pub, silent, talker, silent2 }, null, 1).replace(/\n\s*/g, ' '))
  assert.equal(pub.connected, 3)
  assert.equal(pub.frames, 0, 'no viewer shows a picture')
  assert.ok(pub.packets.audio > 100 && pub.sound > 0, 'the one who may talk is heard')
  assert.deepEqual(pub.people.map((p: any) => [p.role, p.canTalk, p.audio, p.video, p.tracks.join()]).sort(), [['viewer', false, false, false, ''], ['viewer', false, false, false, ''], ['viewer', true, true, false, 'audio']])
  for (const v of [silent, talker, silent2]) {
    assert.equal(v.connections, 1, 'a viewer is connected to the publisher only')
    assert.deepEqual(v.people.map((p: any) => [p.role, p.canTalk, p.tracks.join(), p.width]), [['publisher', true, 'audio,video', 320]])
    assert.ok(v.frames > 20, 'and sees them')
    assert.equal(v.sent.video, 0)
  }
  assert.deepEqual([silent.sent.audio, silent2.sent.audio], [0, 0])

  for (const p of honest) await p.close()

  /** The publisher (as `kind`) and the modified client, some seconds into the call. */
  async function attack(room: string, kind: Kind, claims: object) {
    const pages = [await open(room, {}, kind), await open(room, claims, 'modified')] as const
    await pause(6000)
    const [r, a] = [await look(pages[0]), await look(pages[1])]
    for (const p of pages) await p.close()
    return { r, a }
  }

  const { r: normal } = await attack('control', 'normal', {})
  assert.ok(normal.frames > 20 && normal.sound > 0, 'control: the same client with a publisher token is seen and heard')

  for (const kind of ['normal', 'oldSdk', 'noServer'] as const) for (const [who, claims] of [['viewer', VIEWER], ['talker', TALKER]] as const) {
    const name = `${kind} ${who}`
    const { r, a } = await attack(name.toLowerCase().replace(' ', '-'), kind, claims)
    const mayTalk = name.endsWith('talker')
    console.log(`${name}: attacker sent ${JSON.stringify(a.sent)}; publisher got ${JSON.stringify(r.packets)}, frames ${r.frames}, sound ${r.sound.toFixed(4)}, ${JSON.stringify(r.people)}`)
    assert.equal(r.connected, 1, name)
    assert.ok(a.frames > 20, `${name}: they still see the publisher`)
    assert.ok(a.sent.video > 50, `${name}: the attacker really sends`)
    // An old SDK does not tell the browser to refuse it, so Chrome decodes the picture; but the app never gets it.
    if (kind !== 'oldSdk') assert.equal(r.frames, 0, `${name}: not even decoded`)
    assert.equal(r.people[0].width, 0, `${name}: nothing on the screen`)
    if (name.startsWith('oldSdk')) assert.equal(r.people[0].role, 'publisher', 'really does not know')
    assert.deepEqual(r.people[0].tracks, mayTalk ? ['audio'] : [], `${name}: what the app gets`)
    if (mayTalk) assert.ok(r.sound > 0, `${name}: is heard`)
    else assert.equal(r.sound, 0, `${name}: not heard`)
  }
  console.log('E2E OK: roles')
} finally {
  await browser.close()
  await signaling.close()
  web.server.close()
}
