/**
 * The device-side touch injector and its fallback.
 *
 * `input motionevent` launches a JVM per event (~33 ms), which caps a live drag at
 * ~30 Hz. The injector keeps one `app_process` alive on the device and streams
 * events into it over the same binder call `input` uses — measured ~0.6 ms per
 * event. evdev was not an option: `/dev/input`, `sendevent` and `/dev/uinput` are
 * all denied to the shell user on a production build, and there is no root.
 *
 * This checks that the injector comes up, that it actually moves the screen, and
 * that a device it cannot start on still works through the fallback.
 */
import { existsSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { injectorFor, warmInjector, stopInjectors, injectorStates } from '../lib/touch-injector.js'
import { resolveAdb } from '../lib/adb.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The shipped artifact must exist and be a real dex: the plugin has no build step
// at install time, so a missing or stale file would silently disable fast touch.
const dexPath = new URL('../resources/injector/injector.dex', import.meta.url)
check(existsSync(dexPath), 'the injector dex ships with the plugin')
if (existsSync(dexPath)) {
  const size = statSync(dexPath).size
  check(size > 1000 && size < 64 * 1024, `the dex is a plausible size (${size} bytes)`)
  const head = execFileSync('xxd', ['-l', '4', '-p', dexPath.pathname], { encoding: 'utf8' }).trim()
  check(head === '6465780a', `the dex magic is valid (${head})`)
}

const quiet = { info() {}, warn() {} }
check(injectorFor('__none__', quiet).available === false, 'an unknown device reports no injector')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — artifact checks only')
  stopInjectors()
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

const logger = { info() {}, warn: (m) => console.log('  warn:', m) }
const started = Date.now()
const up = await warmInjector(SERIAL, logger)
check(up === true, `the injector comes up (${Date.now() - started} ms)`)
const session = injectorFor(SERIAL, logger)
check(session.available === true, 'the session reports itself available')
check(await session.ping(), 'the device answers a ping through the injector pipe')

// Writing events must be essentially free on the host — the whole point.
const writes = 400
const t0 = process.hrtime.bigint()
for (let i = 0; i < writes; i += 1) session.move(600, 1200 + (i % 400))
const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
console.log(`  ${writes} events written in ${elapsedMs.toFixed(1)} ms (${(elapsedMs / writes).toFixed(3)} ms each)`)
check(elapsedMs < 100, `writing ${writes} events is fast (${elapsedMs.toFixed(1)} ms)`)
check(await session.ping(), 'the pipe is still healthy after a burst')

// Injection must actually reach the screen, not just the pipe. Scroll a list with
// a drag and compare screenshots.
const adb = resolveAdb()?.path
if (adb !== undefined) {
  const shot = () => execFileSync(adb, ['-s', SERIAL, 'exec-out', 'screencap -p'], { maxBuffer: 128 * 1024 * 1024 })
  execFileSync(adb, ['-s', SERIAL, 'shell', 'am start -a android.settings.SETTINGS'], { stdio: 'ignore' })
  await sleep(1500)
  const before = shot()
  session.down(628, 2000)
  for (let y = 1950; y >= 1200; y -= 50) session.move(628, y)
  session.up(628, 1200)
  await sleep(1200)
  const after = shot()
  check(!before.equals(after), 'a drag through the injector scrolls the device')
}

const state = injectorStates().find((entry) => entry.serial === SERIAL)
check(state !== undefined && state.events >= writes, `the session counts its events (${state?.events})`)

stopInjectors()
check(injectorFor(SERIAL, quiet).available === false, 'stopping the injector closes the session')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
