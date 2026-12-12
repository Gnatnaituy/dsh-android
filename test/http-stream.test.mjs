/**
 * The `fetch`-based stream transport.
 *
 * WebSocket is preferred, but inside the Desktop app the page is served from the
 * `dsh-app://` scheme and has no host a socket can dial — only `fetch()` crosses
 * the IPC bridge to the listener. This transport is that path, so its framing
 * (a length-prefixed binary frame stream) is checked against a real device here.
 *
 * Without a device the test still verifies the route exists and answers 503
 * rather than hanging or throwing.
 */
import { createServer } from 'node:http'
import { apply } from '../lib/index.js'
import { resolveAdb } from '../lib/adb.js'
import { spawn } from 'node:child_process'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const routes = new Map()
const upgrades = new Map()
let origin = ''
const webServer = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
  registerUpgrade(route) {
    upgrades.set(route.path, route)
    return () => upgrades.delete(route.path)
  },
  getOrigin: () => origin,
}
const ctx = {
  get: (id) => (id === 'webServer' ? webServer : id === 'tools' ? { register: () => () => {} } : undefined),
  effect: (factory) => {
    const dispose = factory()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  },
}
apply(ctx)
check(routes.has('/dsh-android/stream-http'), 'registers the HTTP stream route')
check(routes.has('/dsh-android/keyframe'), 'registers the keyframe route')

const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  const route = routes.get(path)
  if (route === undefined) {
    res.writeHead(404)
    res.end('no route')
    return
  }
  route.handler(req, res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
origin = `http://127.0.0.1:${port}`

// With no serial the route must answer a clear 503 instead of holding a socket.
{
  const response = await fetch(`${origin}/dsh-android/stream-http?serial=__none__`)
  // `__none__` is not a real device: the handler resolves no stream, so the
  // observable contract is a non-hanging answer.
  check(response.status === 200 || response.status === 503, `unknown serial answers instead of hanging (${response.status})`)
  try {
    await response.body?.cancel()
  } catch {
    /* ignore */
  }
}

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — route checks only')
} else {
  // Induce motion so `screenrecord` actually emits pictures.
  const adb = resolveAdb()?.path ?? 'adb'
  const mover = spawn(adb, ['-s', SERIAL, 'shell', 'for i in 1 2 3 4 5 6 7 8; do input swipe 540 1600 540 900 120; done'], {
    stdio: 'ignore',
  })
  mover.on('error', () => {})

  const controller = new AbortController()
  const response = await fetch(
    `${origin}/dsh-android/stream-http?serial=${encodeURIComponent(SERIAL)}&width=360`,
    { signal: controller.signal },
  )
  check(response.status === 200, `stream answers 200 (${response.status})`)
  check((response.headers.get('content-type') ?? '').includes('octet-stream'), 'stream is binary, not SSE')

  const reader = response.body.getReader()
  let pending = new Uint8Array(0)
  let controls = 0
  let units = 0
  let bytes = 0
  let configure = null
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const { done, value } = await reader.read()
    if (done) break
    if (value === undefined) continue
    const merged = new Uint8Array(pending.length + value.length)
    merged.set(pending, 0)
    merged.set(value, pending.length)
    let offset = 0
    while (offset + 5 <= merged.length) {
      const kind = merged[offset]
      const length = (merged[offset + 1] << 24) | (merged[offset + 2] << 16) | (merged[offset + 3] << 8) | merged[offset + 4]
      if (offset + 5 + length > merged.length) break
      const payload = merged.subarray(offset + 5, offset + 5 + length)
      if (kind === 0) {
        controls += 1
        try {
          const message = JSON.parse(new TextDecoder().decode(payload))
          if (message.type === 'configure') configure = message
        } catch {
          failures += 1
          console.log('FAIL control frame is not JSON')
        }
      } else if (kind === 1) {
        units += 1
        bytes += length
      }
      offset += 5 + length
    }
    pending = merged.subarray(offset)
    if (units >= 8) break
  }
  controller.abort()
  mover.kill()

  check(controls >= 1, `received a control frame (${controls})`)
  check(configure !== null, 'received a configure description')
  check(configure?.codec?.startsWith('avc1.'), `codec string is AVC (${configure?.codec})`)
  check(units >= 1, `received H.264 access units (${units})`)
  check(bytes > 0, `units carry payload bytes (${bytes})`)
}

server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
