/**
 * Switching a phone between its two adb serials must be free.
 *
 * With the cable in and wireless enabled, one phone has two serials and the pane
 * switches between them. Both used to get their own stream session, and a phone
 * will not encode two `screenrecord` captures at once: each killed the other and
 * both restarted in a loop, which the panel saw as a stream that would not decode.
 *
 * A phone is recognised by its own serial number (`ro.serialno`), not by model —
 * two identical phones share a model but not a serial — and starting a stream
 * releases the session held under the other serial of that same phone.
 */
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { apply } from '../lib/index.js'
import { resolveAdb } from '../lib/adb.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const routes = new Map()
let origin = ''
const webServer = {
  register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  registerUpgrade: () => () => {},
  getOrigin: () => origin,
}
const hostLines = []
apply({
  get: (id) => (id === 'webServer' ? webServer : id === 'tools' ? { register: () => () => {} } : undefined),
  effect: (factory) => {
    const dispose = factory()
    return () => { if (typeof dispose === 'function') dispose() }
  },
  logger: { info: (line) => hostLines.push(line), warn: (line) => hostLines.push(line) },
})
const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, 'http://x').pathname)
  if (route === undefined) { res.writeHead(404); res.end(); return }
  Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${server.address().port}`

const invoke = (method, params = {}) =>
  fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  }).then((response) => response.json())

/** Open the pane's stream for one serial and count what arrives. */
async function watch(serial, milliseconds) {
  const controller = new AbortController()
  const state = { chunks: 0 }
  const reading = (async () => {
    try {
      const response = await fetch(`${origin}/dsh-android/stream-http?serial=${encodeURIComponent(serial)}&width=480`, { signal: controller.signal })
      const reader = response.body.getReader()
      const deadline = Date.now() + milliseconds
      while (Date.now() < deadline) {
        const { done } = await reader.read()
        if (done) break
        state.chunks += 1
      }
    } catch {
      /* aborted by the caller */
    }
  })()
  await sleep(200)
  return {
    chunks: () => state.chunks,
    stop: async () => {
      controller.abort()
      await reading.catch(() => {})
    },
  }
}

check(routes.has('/dsh-android/invoke'), 'the invoke route is registered')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — route checks only')
  server.close()
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

const adb = resolveAdb()?.path ?? 'adb'
const state = await invoke('state')
const wired = state.devices.find((device) => device.kind !== 'network' && device.online)
const wireless = state.devices.find((device) => device.kind === 'network' && device.online)
const encoders = () => {
  try {
    const target = wireless?.serial ?? wired?.serial ?? SERIAL
    return Number(execFileSync(adb, ['-s', target, 'shell', 'ps -A | grep -c "[s]creenrecord"'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
  } catch {
    return 0
  }
}

/** Live (non-zombie) encoders on the device, to spot another host using it. */
const liveEncoders = () => {
  const target = wireless?.serial ?? wired?.serial ?? SERIAL
  try {
    const listing = execFileSync(adb, ['-s', target, 'shell', 'ps -A | grep "[s]creenrecord"'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return listing.split(/\r?\n/).filter((line) => line.trim() !== '' && !line.trim().endsWith('[screenrecord]')).length
  } catch {
    return 0
  }
}

if (wired === undefined || wireless === undefined) {
  console.log('  只有一种传输在线，跳过切换测试')
} else if (liveEncoders() > 0) {
  // A phone encodes one capture at a time. If another host is already streaming it
  // (a running DSH panel, for instance), this test would be measuring that conflict
  // rather than the switch, so it steps aside.
  console.log('  设备上已有编码器在运行（另一个宿主正在串流），跳过切换测试')
} else {
  const before = encoders()
  console.log(`  USB ${wired.serial} | Wi-Fi ${wireless.serial} | encoders ${before}`)

  const first = await watch(wired.serial, 1500)
  await sleep(600)
  await first.stop()
  check(first.chunks() > 0, `the wired transport delivers (${first.chunks()} chunks)`)

  const second = await watch(wireless.serial, 2000)
  await sleep(1000)
  const switched = second.chunks()
  await second.stop()
  check(switched > 0, `switching to Wi-Fi keeps delivering (${switched} chunks)`)

  // The session of the other serial must be gone: it would fight for the encoder.
  check(!hostLines.some((line) => line.includes('已释放同一台设备的另一条传输') === false && line.includes('切换传输') === false && line.includes('将重启')),
    'no encoder restart storm while switching')

  const third = await watch(wired.serial, 2000)
  await sleep(1000)
  const backAgain = third.chunks()
  await third.stop()
  check(backAgain > 0, `switching back to USB keeps delivering (${backAgain} chunks)`)

  // Release both sessions: this test exits with process.exit, which skips the
  // plugin's unload teardown, and a leftover encoder would be felt by the next run.
  await invoke('stream.stop', { serial: wired.serial }).catch(() => {})
  await invoke('stream.stop', { serial: wireless.serial }).catch(() => {})
  await sleep(600)

  const after = encoders()
  console.log(`  encoders ${before} → ${after}`)
  check(after - before <= 1, `the device did not accumulate encoders (${after - before})`)
  check(!hostLines.some((line) => line.includes('将重启')), 'no session restarted its encoder during the switches')
}

server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
