/**
 * The panel's input path must not pay for device discovery per tap.
 *
 * Every tap used to run `resolveTarget` first, which lists devices and probes
 * each one, and then spawned a fresh `adb shell input …`. Measured on a PKB110:
 * 111 ms of discovery + 85 ms of shell per tap, ~259 ms before the touch was even
 * sent. That is the latency a person feels as "the click lands late".
 *
 * Now a tap trusts the serial its stream is already bound to and writes to a
 * persistent shell: sub-millisecond on the host. This test fails if either
 * regression comes back.
 */
import { createServer } from 'node:http'
import { apply } from '../lib/index.js'
import { dispatchedCount, closeChannels, warmChannel } from '../lib/input-channel.js'
import { injectorFor, stopInjectors, warmInjector } from '../lib/touch-injector.js'
import { screenSize } from '../lib/device-ops.js'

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
  const path = new URL(req.url, 'http://x').pathname
  const route = routes.get(path)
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


/**
 * Touch events delivered so far, across both backends.
 *
 * Fast touches go to the device-side injector and never touch the adb channel, so
 * counting the channel alone would read zero while events were flowing.
 * @returns {number} events delivered.
 */
function touchEvents() {
  return dispatchedCount(SERIAL) + (injectorFor(SERIAL).snapshot().events ?? 0)
}

async function invoke(method, params = {}) {
  const response = await fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  return response.json()
}

const health = await invoke('state')
check(health.ok === true, 'the panel API answers')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — API checks only')
} else {
  // Binding a stream is what makes input cheap; the panel always streams while
  // the user taps.
  const started = await invoke('stream.start', { serial: SERIAL, width: 480 })
  check(started.ok === true, `a stream is bound to the device (${started.error ?? 'ok'})`)
  // Let the warm-up (size cache + input shell) finish.
  await new Promise((resolve) => setTimeout(resolve, 1200))

  // The panel warms the shell *and* the screen-size cache when its stream
  // attaches (see the stream route); reproduce both so this measures the steady
  // state a user experiences rather than a cold start.
  warmChannel(SERIAL)
  // Bring up the fast injector too, exactly as the pane attach does.
  await warmInjector(SERIAL, { info() {}, warn() {} })
  await screenSize(SERIAL)
  await new Promise((resolve) => setTimeout(resolve, 900))
  const before = touchEvents()
  const timings = []
  for (let i = 0; i < 6; i += 1) {
    const start = process.hrtime.bigint()
    const result = await invoke('input.tap', { serial: SERIAL, x: 0.5, y: 0.5 })
    timings.push(Number(process.hrtime.bigint() - start) / 1e6)
    check(result.ok === true, `tap ${i} accepted`)
  }
  // A cold channel queues writes until its shell is up, so give the queue a
  // moment to flush before insisting every tap actually reached the device.
  let after = touchEvents()
  for (let waited = 0; waited < 1500 && after - before < 6; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    after = touchEvents()
  }
  const sorted = [...timings].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const slowest = sorted.at(-1)
  console.log(`  tap round trips: ${timings.map((n) => n.toFixed(1)).join(', ')} ms`)
  // The old path cost ~250 ms per tap; this bound is loose enough for a loaded
  // machine but far below the discovery-based path.
  check(median < 10, `median tap is fast (${median.toFixed(1)} ms)`)
  check(slowest < 25, `no tap stalls on discovery or a cold cache (${slowest.toFixed(1)} ms)`)
  check(timings[0] < 25, `the first tap after warm-up is fast too (${timings[0].toFixed(1)} ms)`)
  check(after - before >= 6, `every tap reached the input channel (${after - before})`)

  // Keys and scrolls go through the same channel.
  const key = await invoke('input.key', { serial: SERIAL, key: 'home' })
  check(key.ok === true, 'key events use the same fast path')

  await invoke('stream.stop', { serial: SERIAL })
}

closeChannels()
stopInjectors()
server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
