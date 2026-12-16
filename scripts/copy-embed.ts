/**
 * Copies the built SDK (dist/*.js) to the Rails app, which serves it as the drop-in
 * element:  <script type="module" src="https://turnix.io/embed/v1/turnix-call.js">
 *
 *   npm run pack:embed
 *
 * v1 = signaling protocol 1. Files are plain ES modules that import each other,
 * so the whole folder is copied.
 */
import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const target = fileURLToPath(new URL('../../turnix-rails-backend/public/embed/v1/', import.meta.url))

await rm(target, { recursive: true, force: true })
await mkdir(target, { recursive: true })
// dist/*.js and dist/ui/*.js (the call window), no maps or type files
const files = (await readdir(dist, { recursive: true })).filter(f => f.endsWith('.js'))
for (const file of files) await cp(dist + file, target + file, { recursive: true })
console.log(`copied ${files.length} files to ${target}`)
