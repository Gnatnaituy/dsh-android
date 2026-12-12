/**
 * Regression: a stream stopped by the idle timeout must come back.
 *
 * The panel unmounts whenever the user switches conversation or collapses the
 * column, and the host stops the encoder 90 s later so an unwatched pane costs
 * nothing. The first implementation made that stop *permanent*: the cached
 * session stayed `stopped`, every later `attach()` silently refused to start it,
 * and the pane showed "正在重连" forever no matter how long you waited. That is
 * the bug this file exists to keep fixed.
 *
 * The idle timeout is exercised through `stop()` directly rather than by waiting
 * 90 seconds; the revival path is identical.
 */
import { spawn } from 'node:child_process'
import { DeviceStream } from '../lib/stream.js'
import { resolveAdb } from '../lib/adb.js'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `screenrecord` only emits a picture when the screen changes, so a still phone
 * would legitimately deliver nothing. Scrolling a list for a second gives the
 * encoder something to encode and makes the frame assertions meaningful.
 * @param {string} serial - the device to nudge.
 * @returns {import('node:child_process').ChildProcess} the motion generator.
 */
function nudge(serial) {
  // Resolve adb exactly as the plugin does: on this machine it is not on PATH.
  const adb = resolveAdb()?.path ?? 'adb'
  const child = spawn(adb, ['-s', serial, 'shell', 'for i in 1 2 3 4 5 6 7 8; do input swipe 540 1600 540 900 120; done'], {
    stdio: 'ignore',
  })
  child.on('error', () => {})
  return child
}

const quiet = { info() {}, warn() {} }
const serial = process.env.ANDROID_SERIAL ?? ''

if (serial === '') {
  // Without a device the lifecycle contract is still checkable: a session that
  // never started must not report itself as permanently finished either.
  const s = new DeviceStream({ serial: 'none', logger: quiet })
  s.stop('空闲超时')
  check(s.stopped === true, 'stop marks the session stopped')
  check(s.disposed === false, 'stop is recoverable, not a dispose')
  s.attach({ sendBytes() {}, sendJson() {}, close() {} })
  check(s.stopped === false, 'attach revives a stopped session')
  s.dispose('测试结束')
  check(s.disposed === true, 'dispose marks the session final')
  let attached = false
  s.attach({ sendBytes() { attached = true }, sendJson() {}, close() {} })
  check(s.stopped === true, 'attach cannot revive a disposed session')
  console.log('no ANDROID_SERIAL set — lifecycle-only checks')
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

// Full check against a real device.
const stream = new DeviceStream({ serial, logger: quiet })
const countFrames = () => {
  let frames = 0
  const sub = { sendBytes() { frames += 1 }, sendJson() {}, close() {} }
  const detach = stream.attach(sub)
  return { detach, read: () => frames }
}

await stream.start({ width: 480 })
await sleep(500)
check(stream.running === true, 'encoder starts')

// First viewer sees frames (the screen may be static, so at least the replay).
let viewer = countFrames()
const motion = nudge(serial)
await sleep(2500)
const first = viewer.read()
check(first > 0, `first viewer receives frames (${first})`)
motion.kill()
viewer.detach()

// Simulate the idle timeout firing while nobody is watching.
stream.stop('空闲超时')
check(stream.stopped === true, 'idle stop marks the session stopped')
check(stream.running === false, 'idle stop kills the encoder')
check(stream.disposed === false, 'idle stop is recoverable')

// The user comes back: this is the case that used to be broken forever.
viewer = countFrames()
const motion2 = nudge(serial)
await sleep(2500)
check(stream.running === true, 're-attaching after an idle stop restarts the encoder')
check(stream.stopped === false, 'the session is no longer stopped')
const second = viewer.read()
check(second > 0, `second viewer receives frames (${second})`)
motion2.kill()
check(stream.description !== undefined, 'a fresh SPS was parsed after revival')
viewer.detach()

// A second idle cycle must also recover — the bug would have been one-shot.
stream.stop('空闲超时')
viewer = countFrames()
// A revival has to reload the size, spawn the encoder and wait for its first SPS.
// Poll instead of assuming a duration: a Wi-Fi link under load can be slow without
// anything being wrong.
for (let waited = 0; waited < 8000 && viewer.read() === 0; waited += 200) await sleep(200)
check(stream.running === true, 'a second idle stop also recovers')
check(viewer.read() > 0, 'third viewer receives frames')
viewer.detach()

// Dispose is final.
stream.dispose('测试结束')
check(stream.disposed === true, 'dispose marks the session final')
await sleep(1500)
check(stream.running === false, 'a disposed session stays stopped')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
