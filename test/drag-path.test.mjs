/**
 * Live dragging: the picture must follow the pointer while it is down.
 *
 * A `swipe` performs the whole gesture in one device command, so the pane only
 * moved on release. Following the cursor means streaming incremental touch
 * events. This verifies the host side of that: the session opens on press, moves
 * are forwarded (with repeats elided), and — crucially — a release always lands,
 * because a gesture that loses its UP leaves the device holding a finger down.
 */
import { createServer } from 'node:http'
import { apply } from '../lib/index.js'
import { dispatchedCount, closeChannels } from '../lib/input-channel.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const routes = new Map()
let origin = ''
const webServer = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
  registerUpgrade: () => () => {},
  getOrigin: () => origin,
}
apply({
  get: (id) => (id === 'webServer' ? webServer : id === 'tools' ? { register: () => () => {} } : undefined),
  effect: (factory) => {
    const dispose = factory()
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  },
})
const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, 'http://x').pathname)
  if (route === undefined) {
    res.writeHead(404)
    res.end()
    return
  }
  Promise.resolve(route.handler(req, res)).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${server.address().port}`

async function invoke(method, params = {}) {
  const response = await fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  return response.json()
}

/** Wait until the channel has dispatched at least `wanted` commands. */
async function waitDispatched(wanted, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (dispatchedCount(SERIAL) >= wanted) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

check((await invoke('state')).ok === true, 'the panel API answers')
check(routes.has('/dsh-android/invoke'), 'the invoke route is registered')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — route checks only')
} else {
  const started = await invoke('stream.start', { serial: SERIAL, width: 480 })
  check(started.ok === true, `a stream is bound (${started.error ?? 'ok'})`)
  await new Promise((resolve) => setTimeout(resolve, 900))

  // Down, a few moves, up — the shape of a real drag.
  const before = dispatchedCount(SERIAL)
  const start = await invoke('input.drag.start', { serial: SERIAL, x: 0.5, y: 0.7 })
  check(start.ok === true, 'a drag starts on press')
  for (let i = 1; i <= 4; i += 1) {
    const moved = await invoke('input.drag.move', { serial: SERIAL, x: 0.5, y: 0.7 - i * 0.05 })
    check(moved.ok === true, `move ${i} accepted`)
  }
  // A repeated position must not cost a device-side JVM. The channel is
  // fire-and-forget, so let the moves above drain before taking the baseline.
  check(await waitDispatched(before + 5), 'down and the four moves were dispatched')
  const dispatchedBeforeRepeat = dispatchedCount(SERIAL)
  await invoke('input.drag.move', { serial: SERIAL, x: 0.5, y: 0.7 - 4 * 0.05 })
  await new Promise((resolve) => setTimeout(resolve, 200))
  check(
    dispatchedCount(SERIAL) === dispatchedBeforeRepeat,
    'a move to the same pixel is not re-sent',
  )
  const end = await invoke('input.drag.end', { serial: SERIAL, x: 0.5, y: 0.5 })
  check(end.ok === true, 'the drag ends on release')
  check(await waitDispatched(before + 6), `down/moves/up all reached the device (${dispatchedCount(SERIAL) - before})`)

  // A release with no recorded session still sends UP: a stray UP is ignored,
  // a missing one hangs the touch.
  const strayBefore = dispatchedCount(SERIAL)
  const stray = await invoke('input.drag.end', { serial: SERIAL, x: 0.5, y: 0.5 })
  check(stray.ok === true, 'a stray release is accepted')
  check(await waitDispatched(strayBefore + 1), 'a stray release still lifts the finger')

  // The whole gesture must be cheap on the host: no device discovery per event.
  const timings = []
  for (let i = 0; i < 5; i += 1) {
    const t0 = process.hrtime.bigint()
    await invoke('input.drag.move', { serial: SERIAL, x: 0.5, y: 0.6 - i * 0.01 })
    timings.push(Number(process.hrtime.bigint() - t0) / 1e6)
  }
  const slowest = Math.max(...timings)
  console.log(`  move round trips: ${timings.map((n) => n.toFixed(1)).join(', ')} ms`)
  check(slowest < 25, `a move event is cheap on the host (${slowest.toFixed(1)} ms)`)
  await invoke('input.drag.end', { serial: SERIAL, x: 0.5, y: 0.55 })

  await invoke('stream.stop', { serial: SERIAL })
}

closeChannels()
server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
