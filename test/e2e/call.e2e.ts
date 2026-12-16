/**
 * Real browser test: 3 Chromium tabs join one room via the example page and
 * must all see each other's video over real WebRTC connections.
 *
 *   npm run test:e2e
 *
 * Needs Chromium from Playwright (`npx playwright-core install chromium`) or
 * CHROMIUM_PATH pointing to a Chrome/Chromium binary.
 *
 * Full stack with join tokens (Rails must be running):
 *   TURNIX_API_TOKEN=<project token> \
 *   TOKEN_PUBLIC_KEY_FILE=../turnix-rails-backend/tmp/callsdk/signing_key.pub.pem npm run test:e2e
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium, type Page } from 'playwright-core'
import { HttpEventSink } from '../../../turnix-signaling-server/src/events.ts'
import { startServer } from '../../../turnix-signaling-server/src/server.ts'
import { serveExamples } from '../../scripts/serve-examples.ts'

const keyFile = process.env.TOKEN_PUBLIC_KEY_FILE
// Call tracking (optional): EVENTS_URL=http://localhost:3000/api/v1/callsdk/events EVENTS_SECRET_FILE=…
const newSink = () => process.env.EVENTS_URL
  ? new HttpEventSink({
    url: process.env.EVENTS_URL,
    secret: readFileSync(process.env.EVENTS_SECRET_FILE!, 'utf8').trim(),
    serverName: 'e2e', bootId: crypto.randomUUID(), flushMs: 200, log: line => console.log(line)
  })
  : undefined
const startSignaling = (port: number) => startServer({ port, tokenPublicKey: keyFile ? readFileSync(keyFile, 'utf8') : undefined, events: newSink() })
let signaling = await startSignaling(0)
console.log(`mode: ${signaling.authEnabled ? 'join tokens from the Turnix API' : 'dev (no tokens)'}`)
const web = await serveExamples(0)
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
})

const names = ['Alice', 'Bob', 'Carol']
const captions = (p: Page) => p.$$eval('figcaption', cs => cs.map(c => c.textContent ?? ''))

try {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
  const url = `http://127.0.0.1:${web.port}/examples/basic/?signaling=ws://127.0.0.1:${signaling.port}/v1&room=e2e`
  const pages: Page[] = []
  for (const name of names) {
    const page = await context.newPage()
    page.on('pageerror', err => console.error(`[${name}] page error:`, err.message))
    await page.goto(`${url}&name=${name}`)
    await page.click('#join')
    await page.waitForFunction(() => document.getElementById('status')!.textContent!.startsWith('In room'))
    pages.push(page)
  }

  for (const [i, page] of pages.entries()) {
    await page.waitForFunction(
      () => [...document.querySelectorAll('figcaption')].filter(c => /· connected( ·|$)/.test(c.textContent!)).length === 2,
      null, { timeout: 15_000 }
    )
    await page.waitForFunction(
      () => [...document.querySelectorAll<HTMLVideoElement>('figure:not(#tile-self) video')]
        .every(v => v.videoWidth > 0 && !v.paused && v.readyState >= 2),
      null, { timeout: 15_000 }
    )
    console.log(`✔ ${names[i]} receives video from:`, (await captions(page)).filter(c => !c.includes('(you)')).join(', '))
  }
  assert.deepEqual({ ...signaling.rooms.stats() }, { rooms: 1, peers: 3 })
  // Same machine, no TURN: every connection must be reported as direct.
  for (const page of pages) {
    await page.waitForFunction(() => [...document.querySelectorAll('figcaption')].filter(c => c.textContent!.endsWith('· direct')).length === 2)
  }
  console.log('✔ route detected:', (await captions(pages[0]!)).join(', '))

  // The signaling server restarts: everybody comes back, and no video stops meanwhile.
  for (const page of pages) {
    await page.evaluate(() => {
      const w = window as unknown as { gaps: number[], streams: unknown[] }
      w.gaps = []
      w.streams = []
      document.querySelectorAll<HTMLVideoElement>('figure:not(#tile-self) video').forEach((v, i) => {
        w.streams[i] = v.srcObject
        let last = performance.now()
        w.gaps[i] = 0
        const frame = () => {
          const now = performance.now()
          w.gaps[i] = Math.max(w.gaps[i]!, now - last)
          last = now
          v.requestVideoFrameCallback(frame)
        }
        v.requestVideoFrameCallback(frame)
        setInterval(() => { w.gaps[i] = Math.max(w.gaps[i]!, performance.now() - last) }, 100)
      })
    })
  }
  const { port } = signaling
  await signaling.close()
  await new Promise(r => setTimeout(r, 3000)) // a restart takes a moment
  signaling = await startSignaling(port)
  for (let i = 0; i < 200 && signaling.rooms.stats().peers < 3; i++) await new Promise(r => setTimeout(r, 100))
  assert.deepEqual({ ...signaling.rooms.stats() }, { rooms: 1, peers: 3 })
  await new Promise(r => setTimeout(r, 2000))
  for (const [i, page] of pages.entries()) {
    const gaps = await page.evaluate(() => {
      const w = window as unknown as { gaps: number[], streams: unknown[] }
      return [...document.querySelectorAll<HTMLVideoElement>('figure:not(#tile-self) video')].map((v, n) => v.srcObject === w.streams[n] ? w.gaps[n]! : Infinity)
    })
    console.log(`✔ signaling restarted, ${names[i]}: longest pause in the videos ${gaps.map(g => `${Math.round(g)} ms`).join(', ')}`)
    assert.equal(gaps.length, 2)
    assert.ok(gaps.every(g => g < 1500), 'the video stopped')
  }

  // Bob mutes mic and camera: Alice and Carol must see it.
  const bobCaption = (p: Page) => p.$$eval('figcaption', cs => cs.map(c => c.textContent ?? '').find(t => t.startsWith('Bob')) ?? '')
  await pages[1]!.click('#mic')
  await pages[1]!.click('#cam')
  for (const p of [pages[0]!, pages[2]!]) {
    await p.waitForFunction(() => [...document.querySelectorAll('figcaption')]
      .some(c => c.textContent!.startsWith('Bob · mic off · cam off')))
  }
  console.log('✔ Bob muted, Alice sees:', await bobCaption(pages[0]!))
  await pages[1]!.click('#mic')
  await pages[0]!.waitForFunction(() => [...document.querySelectorAll('figcaption')]
    .some(c => c.textContent!.startsWith('Bob · cam off · connected')))
  console.log('✔ Bob unmuted mic, Alice sees:', await bobCaption(pages[0]!))

  await pages[1]!.click('#leave')
  await pages[0]!.waitForFunction(() => document.querySelectorAll('figure').length === 2)
  console.log('✔ after Bob left, Alice sees:', (await captions(pages[0]!)).join(', '))
  assert.deepEqual({ ...signaling.rooms.stats() }, { rooms: 1, peers: 2 })

  // Bob comes back in the same tab (camera still off): Alice must see that right away.
  await pages[1]!.click('#join')
  await pages[0]!.waitForFunction(() => [...document.querySelectorAll('figcaption')]
    .some(c => c.textContent!.startsWith('Bob · cam off')))
  await pages[0]!.waitForFunction(
    () => [...document.querySelectorAll('figcaption')].filter(c => /· connected( ·|$)/.test(c.textContent!)).length === 2,
    null, { timeout: 15_000 }
  )
  console.log('✔ Bob rejoined, Alice sees:', (await captions(pages[0]!)).join(', '))
  console.log('\nE2E OK')
} finally {
  await browser.close()
  await signaling.close()
  web.server.close()
}
