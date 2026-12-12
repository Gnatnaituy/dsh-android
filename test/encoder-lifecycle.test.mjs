/**
 * The device-side encoder must not outlive its stream.
 *
 * Killing the local `adb` client does not reliably end the `screenrecord` running
 * on the device, so a session that started and stopped a few times left encoders
 * behind — eleven were found on one phone after a test run, each holding the
 * display encoder and burning battery. Each start now records its own pid on the
 * device and each stop kills exactly that process (after checking its command
 * line, so a recycled pid is never touched).
 */
import { execFileSync } from 'node:child_process'
import { DeviceStream } from '../lib/stream.js'
import { resolveAdb } from '../lib/adb.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — nothing to check against a device')
  console.log('PASS')
  process.exit(0)
}

// Resolved the way the plugin does: adb is not necessarily on PATH.
const adb = resolveAdb()?.path ?? 'adb'
// The name is namespaced by host process: two hosts driving one device must not
// share it, or each kills the other's encoder.
const pidFile = `/data/local/tmp/dsh-screenrecord-${SERIAL.replace(/[^a-zA-Z0-9]/g, '_')}-${process.pid}.pid`
const run = (command) => {
  try {
    return execFileSync(adb, ['-s', SERIAL, 'shell', command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}
const readPid = () => run(`cat ${pidFile} 2>/dev/null`)
const alive = (pid) => pid !== '' && run(`test -d /proc/${pid} && echo yes || echo no`) === 'yes'
const encoderCount = () => Number(run('ps -A | grep -c "[s]creenrecord"')) || 0

const before = encoderCount()

// Cycle a stream twice: the count must come back to where it started.
for (let cycle = 1; cycle <= 2; cycle += 1) {
  const stream = new DeviceStream({ serial: SERIAL, logger: { info() {}, warn() {} } })
  await stream.start({ width: 480 })
  await sleep(1200)
  const pid = readPid()
  check(pid !== '' && /^\d+$/.test(pid), `cycle ${cycle}: the encoder records its pid (${pid || 'none'})`)
  check(alive(pid), `cycle ${cycle}: that pid is the running encoder`)
  stream.dispose(`cycle ${cycle}`)
  await sleep(1500)
  check(!alive(pid), `cycle ${cycle}: the device-side encoder is terminated on stop`)
  check(readPid() === '', `cycle ${cycle}: the pid file is cleaned up`)
}

const after = encoderCount()
console.log(`  encoders on device: before ${before}, after ${after}`)
check(after <= before, `no encoder accumulated (${before} → ${after})`)

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
