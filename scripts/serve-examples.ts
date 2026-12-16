/**
 * Static file server for the examples (serves the repo root, so examples can
 * import ../../dist). Local development only.
 *
 *   PORT=8788 node scripts/serve-examples.ts
 *
 * With TURNIX_API_TOKEN set it also plays "your backend": POST /token asks
 * Turnix for a join token, so the API token never reaches the browser.
 *   TURNIX_API_TOKEN=...            project API token (dashboard -> API tokens)
 *   TURNIX_API_URL=http://localhost:3000   Turnix API base (default)
 */
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml'
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > 10_000) throw new Error('body too large')
  }
  return body ? JSON.parse(body) as Record<string, unknown> : {}
}

/** Example "backend" endpoint: { room, name } -> Turnix join token. */
async function handleToken(req: IncomingMessage, res: ServerResponse, apiToken: string, apiUrl: string) {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  try {
    const { room, name } = await readJson(req)
    // A real app would check its own login here and pass its user id.
    const upstream = await fetch(`${apiUrl}/api/v1/callsdk/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${apiToken}` },
      body: JSON.stringify({ room, name, user_id: typeof name === 'string' && name ? `demo-${name.toLowerCase().replace(/[^a-z0-9]/g, '')}` : undefined })
    })
    const body = await upstream.json()
    // A real app would log this and show its users only a neutral message; here the developer is the user.
    if (!upstream.ok) console.error('[turnix] No call token:', { status: upstream.status, error: body.error, code: body.code, dashboard_url: body.dashboard_url })
    json(upstream.status, body)
  } catch (err) {
    console.error('[turnix] No call token:', err)
    json(502, { error: `Turnix API not reachable at ${apiUrl}: ${(err as Error).message}` })
  }
}

export async function serveExamples(port = 8788, host = '127.0.0.1'): Promise<{ server: Server, port: number }> {
  const apiToken = process.env.TURNIX_API_TOKEN
  const apiUrl = process.env.TURNIX_API_URL ?? 'http://localhost:3000'
  const server = createServer(async (req, res) => {
    let path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    if (path === '/token') {
      if (!apiToken) {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'TURNIX_API_TOKEN not set: join tokens disabled' }))
      }
      if (req.method !== 'POST') {
        res.writeHead(405)
        return res.end()
      }
      return handleToken(req, res, apiToken, apiUrl)
    }
    if (path === '/') {
      res.writeHead(302, { location: '/examples/basic/' })
      return res.end()
    }
    if (path.endsWith('/')) path += 'index.html'
    const file = normalize(join(ROOT, path))
    if (!file.startsWith(ROOT) || file.includes(`${sep}node_modules${sep}`)) {
      res.writeHead(403)
      return res.end()
    }
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise<void>(resolve => server.listen(port, host, resolve))
  return { server, port: (server.address() as AddressInfo).port }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? '127.0.0.1'
  const { port } = await serveExamples(Number(process.env.PORT ?? 8788), host)
  console.log(`examples: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`)
  console.log('expects the signaling server on ws://<same host>:8787/v1 (override with ?signaling=ws://...)')
  console.log(process.env.TURNIX_API_TOKEN
    ? `join tokens: from ${process.env.TURNIX_API_URL ?? 'http://localhost:3000'} via POST /token`
    : 'join tokens: off (set TURNIX_API_TOKEN to fetch them from Turnix)')
}
