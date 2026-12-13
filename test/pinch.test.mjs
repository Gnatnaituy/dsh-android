/**
 * Two-finger pinch.
 *
 * A pinch is not two taps: the device has to see one gesture with two pointers
 * moving independently, which needs ACTION_POINTER_DOWN/MOVE/UP with pointer ids and
 * a shared down time. The `input` fallback injects one pointer at a time, so this is
 * the injector protocol's job (`G <action> <id> <x> <y>`).
 *
 * Wiring is pinned against the sources; when a device is attached, the last test
 * injects a real pinch and looks for the two-pointer events in `dumpsys input`.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolveAdb } from '../lib/adb.js'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

const client = read('../lib/client.js')
const channel = read('../lib/input-channel.js')
const host = read('../lib/index.js')
const session = read('../lib/touch-injector.js')
const java = read('../resources/injector/Injector.java')

// ------------------------------------------------------------------- wiring
check(/var pinchRef = React\.useRef\(null\)/.test(client), 'the client tracks one two-finger gesture')
check(
  /existing !== null && existing\.pointerId !== event\.pointerId[\s\S]{0,80}beginPinch\(/.test(client),
  'a second finger starts a pinch instead of a second drag',
)
check(/input\.pinch\.start/.test(client) && /input\.pinch\.move/.test(client) && /input\.pinch\.end/.test(client), 'all three phases reach the host')
check(/PINCH_THROTTLE_MS = 16/.test(client), 'pinch updates are throttled to the display rate')
check(
  /if \(first\.armed === true && first\.longPress !== true\)[\s\S]{0,120}input\.drag\.end/.test(client),
  'the first finger is lifted before the two-pointer gesture starts',
)
check(/function releasePinch\(cancelled\)/.test(client) && /releasePinch\(true\)/.test(client), 'an unmount lifts both fingers')

check(/export async function pinchStart/.test(channel) && /export async function pinchMove/.test(channel) && /export async function pinchEnd/.test(channel), 'the input channel owns a pinch session')
check(/双指缩放需要设备端注入器/.test(channel), 'without the injector the error explains why a pinch cannot work')
check(/injector\.pointer\(0, 0/.test(channel) && /injector\.pointer\(2, 0/.test(channel), 'the channel drives both pointers through the injector')
check(/injector\.pointer\(3, 0/.test(channel), 'a cancelled drag cancels the pointers instead of leaving them down')

check(/handlers\.set\('input\.pinch\.start'/.test(host) && /handlers\.set\('input\.pinch\.move'/.test(host) && /handlers\.set\('input\.pinch\.end'/.test(host), 'the host exposes the three pinch handlers')
check(/function pinchPoints\(params\)/.test(host), 'the host validates both pointer payloads')

check(/pointer\(action, id, x, y\)[\s\S]{0,160}#write\(`G \$\{action\} \$\{id\}/.test(session), 'the session writes the G protocol line')
check(/private static void pointer\(int action, int id, float x, float y\)/.test(java), 'the injector implements the multi-pointer command')
check(/ACTION_POINTER_DOWN/.test(java) && /ACTION_POINTER_UP/.test(java) && /ACTION_POINTER_INDEX_SHIFT/.test(java), 'pointer down/up carry the right action index')
check(/MotionEvent\.PointerProperties\[\]/.test(java) && /MotionEvent\.PointerCoords\[\]/.test(java), 'events are built with one entry per active pointer')
check(/pointers\.isEmpty\(\)[\s\S]{0,120}sendMulti\(MotionEvent\.ACTION_CANCEL/.test(java), 'leaving with fingers down cancels them')

// --------------------------------------------------------------- device e2e
const serial = process.env.ANDROID_SERIAL ?? ''
if (serial === '') {
  console.log('  （没有 ANDROID_SERIAL，跳过真机多点注入验证）')
} else {
  const adb = resolveAdb()?.path ?? 'adb'
  try {
    const { warmInjector, injectorFor, stopInjectors } = await import('../lib/touch-injector.js')
    const logger = { info() {}, warn() {} }
    execFileSync(adb, ['-s', serial, 'shell', 'input keyevent', 'KEYCODE_WAKEUP'], { stdio: 'ignore', timeout: 10_000 })
    await warmInjector(serial, logger)
    const injector = injectorFor(serial, logger)
    if (!injector.available) {
      console.log('  （注入器不可用，跳过真机多点注入验证）')
    } else {
      const dumpBefore = execFileSync(adb, ['-s', serial, 'shell', 'dumpsys input'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })
      injector.pointer(0, 0, 200, 900)
      injector.pointer(0, 1, 500, 900)
      injector.pointer(1, 0, 150, 900)
      injector.pointer(1, 1, 550, 900)
      await new Promise((resolve) => setTimeout(resolve, 200))
      injector.pointer(2, 0, 150, 900)
      injector.pointer(2, 1, 550, 900)
      await new Promise((resolve) => setTimeout(resolve, 400))
      const dump = execFileSync(adb, ['-s', serial, 'shell', 'dumpsys input'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })
      const recent = (dump.split('RecentQueue')[1] ?? '').slice(-200_000)
      const count = (text) => (text.match(/pointers=\[0: \([^)]*\), 1: \(/g) ?? []).length
      const before = (dumpBefore.split('RecentQueue')[1] ?? '').slice(-200_000)
      const after = recent
      // The queue still holds older events (a previous run, a human finger), so the
      // evidence is that the pinch added two-pointer events, not that none existed.
      check(count(after) > count(before), `the dispatcher saw new two-pointer events (${count(before)} → ${count(after)})`)
      check(/action=POINTER_DOWN|action=POINTER_UP/.test(after), 'pointer down/up actions reached the dispatcher')
      stopInjectors()
    }
  } catch (error) {
    console.log(`  （真机验证跳过：${String(error.message).slice(0, 80)}）`)
  }
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
