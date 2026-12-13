/**
 * Using the device from the computer with its own panel dark.
 *
 * Powering the display down is not an option: it engages the keyguard, and the
 * stream then shows the lock-screen clock instead of the app. Brightness is
 * different — it drives the panel's backlight, not composition — so the pane dims
 * the screen to zero, which leaves the stream and input untouched.
 *
 * The important half of this test is the restore path: a phone left at zero
 * brightness with no visible UI would be a bad thing to walk away from, so the
 * previous settings must come back on demand and on unload.
 */
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { apply } from '../lib/index.js'
import { resolveAdb } from '../lib/adb.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const routes = new Map()
let origin = ''
const webServer = {
  register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  registerUpgrade: () => () => {},
  getOrigin: () => origin,
}
apply({
  get: (id) => (id === 'webServer' ? webServer : id === 'tools' ? { register: () => () => {} } : undefined),
  effect: (factory) => {
    const dispose = factory()
    return () => { if (typeof dispose === 'function') dispose() }
  },
})
const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, 'http://x').pathname)
  if (route === undefined) { res.writeHead(404); res.end(); return }
  Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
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

check(routes.has('/dsh-android/invoke'), 'the invoke route is registered')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — route checks only')
  server.close()
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

const adb = resolveAdb()?.path ?? 'adb'
const shell = (command) => {
  try {
    return execFileSync(adb, ['-s', SERIAL, 'shell', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}
const readSetting = (key) => shell(`settings get ${key}`)

// The device's own state, restored at the end no matter what.
const deviceBrightness = readSetting('system screen_brightness')
const deviceMode = readSetting('system screen_brightness_mode')
const originalStayOn = readSetting('global stay_on_while_plugged_in')

// The contract under test is "restore what was there", which a phone already at
// brightness 0 (or on adaptive brightness) cannot demonstrate: restoring 0 would
// look identical to failing. Put a known manual level in place first, and treat that
// as the state the plugin must bring back.
const baselineBrightness = deviceBrightness === '' || deviceBrightness === '0' ? '140' : deviceBrightness
const baselineMode = '0'
if (deviceBrightness !== baselineBrightness || deviceMode !== baselineMode) {
  shell(`settings put system screen_brightness ${baselineBrightness}`)
  shell(`settings put system screen_brightness_mode ${baselineMode}`)
}
const originalBrightness = readSetting('system screen_brightness')
const originalMode = readSetting('system screen_brightness_mode')
console.log(`  基线: brightness=${originalBrightness} mode=${originalMode} stay_on=${originalStayOn}（设备原本 ${deviceBrightness}/${deviceMode}）`)

/** Put the screen back, whatever happens below. */
async function restoreAll() {
  await invoke('screen.dim', { serial: SERIAL, dim: false }).catch(() => {})
  // The plugin's own restore already ran; this covers a host that died mid-test.
  shell(`settings put system screen_brightness ${deviceBrightness === '' || deviceBrightness === '0' ? '140' : deviceBrightness}`)
  if (deviceMode !== '') shell(`settings put system screen_brightness_mode ${deviceMode}`)
  if (originalStayOn !== '') shell(`settings put global stay_on_while_plugged_in ${originalStayOn}`)
}

try {
  const on = await invoke('screen.dim', { serial: SERIAL, dim: true })
  check(on.ok === true, 'dimming is accepted')
  check(readSetting('system screen_brightness') === '0', 'the panel brightness is zero')
  check(readSetting('system screen_brightness_mode') === '0', 'adaptive brightness is off, so it cannot undo the dim')

  const state = await invoke('state', { serial: SERIAL })
  check(state.dim === true, 'the panel reports the dimmed state so a reload keeps the toggle on')
  check(Array.isArray(state.dimSerials) && state.dimSerials.includes(SERIAL), 'the dimmed serial is listed for a pane showing another device')

  // Content must be untouched: the point is a dark panel, not a dark picture.
  // Capture to a device-side file: piping a multi-megabyte PNG back through adb
  // as text hits the subprocess buffer limit and would fail for the wrong reason.
  const capturedBytes = Number(shell('screencap -p /data/local/tmp/dsh-dim-check.png && stat -c %s /data/local/tmp/dsh-dim-check.png'))
  shell('rm -f /data/local/tmp/dsh-dim-check.png')
  check(capturedBytes > 10_000, `the screen still captures while dimmed (${capturedBytes} bytes)`)

  const again = await invoke('screen.dim', { serial: SERIAL, dim: true })
  check(again.ok === true && again.already === true, 'dimming twice is a no-op')

  const off = await invoke('screen.dim', { serial: SERIAL, dim: false })
  check(off.ok === true, 'restoring is accepted')
  // With adaptive brightness restored, the system may re-pick the level itself, so
  // the contract is "not left dark", plus an exact match when it was manual.
  const restoredBrightness = readSetting('system screen_brightness')
  check(restoredBrightness !== '0', `brightness is no longer zero (${restoredBrightness})`)
  check(readSetting('system screen_brightness_mode') === originalMode, 'adaptive brightness restored')
  if (originalMode === '0' && originalBrightness !== '') {
    check(restoredBrightness === originalBrightness, `manual brightness restored exactly (${restoredBrightness})`)
  }
  if (originalStayOn !== '') {
    check(readSetting('global stay_on_while_plugged_in') === originalStayOn, 'stay-awake restored')
  }

  const stateAfter = await invoke('state', { serial: SERIAL })
  check(stateAfter.dim === false && stateAfter.dimSerials.length === 0, 'the dimmed state clears')
} finally {
  await restoreAll()
}

server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
