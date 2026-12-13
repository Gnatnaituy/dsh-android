/**
 * The panel-facing host additions.
 *
 * Covered here, all against a stub `adb` script selected with `$ADB`, so no phone
 * and no real adb server is involved:
 *
 *   - `log.start` / `log.tail` / `log.stop`: the live logcat ring the drawer polls;
 *   - `device.settings` / `device.set`: the settings menu's reads and writes;
 *   - `record.start` / `record.stop`: screen recording to a pulled MP4;
 *   - `wireless.connect`'s stale-adb-server recovery (kill-server → retry once);
 *   - `DeviceStream.attach` waking a dozing device without blocking the attach.
 *
 * The handlers are exercised through the real `/dsh-android/invoke` route on a real
 * HTTP server (the same shape the other host tests use), so what is tested is
 * exactly what the panel calls.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Poll a synchronous predicate until it holds.
 * @param {() => boolean} predicate - what to wait for.
 * @param {number} [timeoutMs] - ceiling.
 * @returns {Promise<boolean>} whether it held before the deadline.
 */
async function waitUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(50)
  }
  return false
}

// ------------------------------------------------------------------ the stub

const dir = mkdtempSync(join(tmpdir(), 'dsh-android-host-dev-'))
const adbPath = join(dir, 'adb')
const callsPath = join(dir, 'calls.log')
const connectCountPath = join(dir, 'connect.count')
const ticksPath = join(dir, 'ticks.log')
const logPidPath = join(dir, 'logcat.pid')
const fixturePath = join(dir, 'fixture.mp4')
writeFileSync(fixturePath, Buffer.from('stub-mp4-fixture-bytes'))
const FIXTURE_BYTES = statSync(fixturePath).size

const CALLS = JSON.stringify(callsPath)
const CONNECTCOUNT = JSON.stringify(connectCountPath)
const TICKS = JSON.stringify(ticksPath)
const LOGPID = JSON.stringify(logPidPath)
const FIXTURE = JSON.stringify(fixturePath)

/**
 * One stub answers every command the host issues. `LOGDEV` emits 600 structured
 * lines once and then sleeps (a stable ring for the parse/filter tests); `TICKDEV`
 * writes a tick forever (a collector that can be proven dead after stop); `DEADDEV`
 * exits immediately after one line (a collector the next tail has to restart).
 * `connect` fails with "Connection refused" once, then succeeds, which is exactly
 * the stale-server case the recovery exists for.
 */
const STUB = `#!/bin/sh
printf '%s\\n' "$*" >> ${CALLS}
CMD="$*"
case "$CMD" in
  *"-s LOGDEV logcat"*)
    echo "--------- beginning of main"
    i=1
    while [ "$i" -le 600 ]; do
      case $((i % 6)) in
        0) lvl=V ;;
        1) lvl=D ;;
        2) lvl=I ;;
        3) lvl=W ;;
        4) lvl=E ;;
        5) lvl=F ;;
      esac
      case $((i % 3)) in
        0) tag=com.example ;;
        1) tag=OtherTag ;;
        2) tag=ThirdTag ;;
      esac
      printf ' 1699999999.%03d  1000  1000 %s %s: marker-%d\\n' "$i" "$lvl" "$tag" "$i"
      i=$((i + 1))
    done
    echo $$ > ${LOGPID}
    exec sleep 120
    ;;
  *"-s TICKDEV logcat"*)
    while :; do
      echo tick >> ${TICKS}
      printf ' %s.000  1000  1000 I Ticker: tick\\n' "$(date +%s)"
      sleep 0.05
    done
    ;;
  *"-s DEADDEV logcat"*)
    echo " 1700000000.500  1000  1000 W DeadTag: one shot"
    exit 0
    ;;
  *"devices -l"*)
    echo "List of devices attached"
    n=$(cat ${CONNECTCOUNT} 2>/dev/null || echo 0)
    if [ "$n" -ge 2 ]; then
      echo "192.168.1.50:5555       device product:PKB110 model:TestPhone device:test transport_id:1"
    fi
    exit 0
    ;;
  *"version"*)
    echo "Android Debug Bridge version 1.0.41"
    exit 0
    ;;
  "connect "*)
    n=$(cat ${CONNECTCOUNT} 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > ${CONNECTCOUNT}
    if [ "$n" -lt 2 ]; then
      echo "failed to connect to '$*': Connection refused"
      exit 1
    fi
    echo "connected to $*"
    exit 0
    ;;
  *"kill-server"*)
    echo "killed"
    exit 0
    ;;
  *"start-server"*)
    echo "started"
    exit 0
    ;;
  *"shell dumpsys power"*)
    if [ -n "$WAKE_AWAKE" ]; then
      echo "mWakefulness=Awake"
    else
      echo "mWakefulness=Dozing"
    fi
    exit 0
    ;;
  *"shell cmd uimode night"*)
    case "$CMD" in
      *"uimode night auto"*|*"uimode night yes"*|*"uimode night no"*) exit 0 ;;
    esac
    echo "Night mode: yes"
    exit 0
    ;;
  *"shell settings get system font_scale"*)
    \${FAIL_SETTINGS:+exit 1}
    echo "1.15"
    exit 0
    ;;
  *"shell settings get global window_animation_scale"*)
    echo "0.5"
    exit 0
    ;;
  *"shell settings get global stay_on_while_plugged_in"*)
    echo "7"
    exit 0
    ;;
  *"shell settings get system accelerometer_rotation"*)
    echo "0"
    exit 0
    ;;
  *"shell settings get system user_rotation"*)
    echo "2"
    exit 0
    ;;
  *"shell wm density"*)
    case "$CMD" in
      *"wm density reset"*|*"wm density "[0-9]*) exit 0 ;;
    esac
    echo "Physical density: 420"
    echo "Override density: 500"
    exit 0
    ;;
  *"shell wm size"*)
    case "$CMD" in
      *"wm size reset"*|*"wm size "[0-9]*) exit 0 ;;
    esac
    echo "Physical size: 1080x2400"
    echo "Override size: 1000x2200"
    exit 0
    ;;
  *"shell getprop persist.sys.locale"*)
    echo "zh-CN"
    exit 0
    ;;
  *"shell getprop ro.product.model"*)
    echo "TestPhone"
    echo "14"
    echo "34"
    exit 0
    ;;
  *" pull "*)
    cp ${FIXTURE} "$5"
    exit 0
    ;;
  *"screenrecord --output-format=h264 --bit-rate 8000000"*)
    exit 0
    ;;
esac
exit 0
`
writeFileSync(adbPath, STUB)
chmodSync(adbPath, 0o755)
process.env.ADB = adbPath

const calls = () => (existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '')
const callsSince = (offset) => calls().slice(offset)

// ----------------------------------------------------------- the plugin host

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
const disposers = []
const registeredTools = []
const ctx = {
  get: (id) => {
    if (id === 'webServer') return webServer
    if (id === 'tools') {
      return {
        register(definition) {
          registeredTools.push(definition)
          return () => {}
        },
      }
    }
    return undefined
  },
  effect(factory) {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
    return () => {}
  },
}

const { apply } = await import('../lib/index.js')
apply(ctx)

check(routes.has('/dsh-android/invoke'), 'registers the panel invoke route')
check(registeredTools.length > 0, 'still registers the agent tools')

const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
  if (route === undefined) {
    res.writeHead(404)
    res.end('no route')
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
 * Call one invoke method exactly as the panel does.
 * @param {string} method - the handler name.
 * @param {object} [params] - its payload.
 * @returns {Promise<object>} the JSON answer.
 */
async function invoke(method, params = {}) {
  const response = await fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  return response.json()
}

/**
 * Poll `log.tail` until the collector has seen enough lines.
 * @param {string} serial - the device.
 * @param {object} params - extra tail parameters.
 * @param {number} minCursor - cursor value that means "everything arrived".
 * @returns {Promise<object|undefined>} the last answer.
 */
async function pollTail(serial, params, minCursor) {
  const deadline = Date.now() + 8000
  let result
  while (Date.now() < deadline) {
    result = await invoke('log.tail', { serial, ...params })
    if (result.ok === true && result.cursor >= minCursor) return result
    await sleep(50)
  }
  return result
}

// ------------------------------------------------------------ live logcat ring

const logStart = await invoke('log.start', { serial: 'LOGDEV' })
check(logStart.ok === true && logStart.serial === 'LOGDEV' && typeof logStart.cursor === 'number', 'log.start starts a collector')
check(
  await waitUntil(() => calls().includes('-s LOGDEV logcat -v epoch -b main -b system -b crash')),
  'the collector reads main, system and crash buffers with epoch timestamps',
)

// 600 structured lines plus one separator = sequence numbers 1..601.
const cappedTail = await pollTail('LOGDEV', { cursor: 0, limit: 500 }, 601)
check(cappedTail?.ok === true && cappedTail.cursor === 601, `the collector delivered every line (cursor ${cappedTail?.cursor})`)
check(cappedTail?.lines.length === 500, `a tail asked for 500 returns 500 (${cappedTail?.lines.length})`)
check(cappedTail?.dropped === 101, `the 601 total minus the 500 cap is reported as dropped (${cappedTail?.dropped})`)
check(cappedTail?.lines[0]?.i === 102 && cappedTail?.lines[499]?.i === 601, 'the newest lines are kept and sequence numbers are monotonic')

const lastLine = cappedTail?.lines.find((entry) => entry.text === 'marker-600')
check(
  lastLine?.level === 'V' && lastLine?.tag === 'com.example' && Math.abs(lastLine?.t - 1699999999.6) < 1e-6,
  `an epoch line parses into level/tag/text/time (${JSON.stringify(lastLine)})`,
)

const repeated = await invoke('log.tail', { serial: 'LOGDEV', cursor: cappedTail.cursor })
check(repeated.ok === true && repeated.lines.length === 0 && repeated.cursor === cappedTail.cursor, 'polling with the newest cursor returns nothing new')

const defaultLimitTail = await invoke('log.tail', { serial: 'LOGDEV', cursor: 0 })
check(
  defaultLimitTail.lines.length === 200 && defaultLimitTail.dropped === 401,
  `the default limit is 200 and counts the rest (${defaultLimitTail.lines.length}/${defaultLimitTail.dropped})`,
)

const oversizedTail = await invoke('log.tail', { serial: 'LOGDEV', cursor: 0, limit: 1000 })
check(oversizedTail.lines.length === 500 && oversizedTail.dropped === 101, 'a huge limit is clamped to 500')

const severityTail = await invoke('log.tail', { serial: 'LOGDEV', cursor: 0, minLevel: 'W', limit: 500 })
check(severityTail.lines.length === 301, `minLevel=W keeps W/E/F plus the separator (${severityTail.lines.length})`)
check(
  severityTail.lines.every((entry) => entry.level === '-' || 'WEF'.includes(entry.level)),
  'minLevel=W drops V/D/I lines',
)
check(severityTail.lines.filter((entry) => entry.level === '-').length === 1, 'separator lines survive severity filtering')
const separator = severityTail.lines.find((entry) => entry.level === '-')
check(separator?.tag === '' && separator?.text.startsWith('--------- beginning of main'), 'a logcat banner is kept with a `-` level and no tag')

const packageTail = await invoke('log.tail', { serial: 'LOGDEV', cursor: 0, package: 'COM.EXAMPLE', limit: 500 })
check(packageTail.lines.length === 200, `the package filter is case-insensitive (${packageTail.lines.length})`)
check(
  packageTail.lines.every((entry) => entry.tag.toLowerCase().includes('com.example') || entry.text.toLowerCase().includes('com.example')),
  'the package filter matches the tag',
)
const textTail = await invoke('log.tail', { serial: 'LOGDEV', cursor: 0, package: 'marker-599' })
check(textTail.lines.length === 1 && textTail.lines[0].text === 'marker-599', 'the package filter matches the message text as well')

// Stop must actually kill the child, not just forget it.
const pidReady = await waitUntil(() => existsSync(logPidPath))
check(pidReady, 'the collector child recorded its pid')
const logPid = Number(readFileSync(logPidPath, 'utf8').trim())
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
check(Number.isFinite(logPid) && logPid > 0 && alive(logPid), 'that pid is the running collector')
const logStop = await invoke('log.stop', { serial: 'LOGDEV' })
check(logStop.ok === true, 'log.stop answers ok')
check(await waitUntil(() => !alive(logPid)), 'log.stop kills the collector child')

// A collector that dies on its own is restarted by the next tail, keeping its ring.
const tickStart = await invoke('log.start', { serial: 'TICKDEV' })
check(tickStart.ok === true, 'a second serial gets its own collector')
const tickTail = await pollTail('TICKDEV', { cursor: 0 }, 5)
check(tickTail?.ok === true && tickTail.lines.length > 0, 'the ticking collector delivers lines')
await invoke('log.stop', { serial: 'TICKDEV' })
// The kill signal is delivered asynchronously, so let any tick already in flight
// land before sampling twice: a stable size between the samples is the contract.
await sleep(150)
const ticksSettled = statSync(ticksPath).size
await sleep(300)
check(
  statSync(ticksPath).size === ticksSettled,
  `a stopped collector stops writing ticks (settled ${ticksSettled}, now ${statSync(ticksPath).size})`,
)

const deadStart = await invoke('log.start', { serial: 'DEADDEV' })
check(deadStart.ok === true, 'a one-shot collector still starts')
const deadFirst = await pollTail('DEADDEV', { cursor: 0 }, 1)
check(deadFirst?.lines.length === 1 && deadFirst.lines[0].tag === 'DeadTag', 'the one-shot collector delivers its line')
let deadSecond
for (let waited = 0; waited < 6000; waited += 100) {
  deadSecond = await invoke('log.tail', { serial: 'DEADDEV', cursor: deadFirst.cursor })
  if (deadSecond.ok === true && deadSecond.lines.length > 0) break
  await sleep(100)
}
check(
  deadSecond?.lines.length === 1 && deadSecond.lines[0].i > deadFirst.lines[0].i,
  `the next tail restarts a dead collector without resetting its sequence (${deadSecond?.lines[0]?.i})`,
)
await invoke('log.stop', { serial: 'DEADDEV' })

// -------------------------------------------------------------- device settings

const settings = await invoke('device.settings', { serial: 'FAKE' })
const expectedSettings = {
  nightMode: 'yes',
  fontScale: 1.15,
  density: 500,
  size: '1000x2200',
  animations: 0.5,
  locale: 'zh-CN',
  stayAwake: true,
  rotation: 2,
}
check(settings.ok === true, `device.settings answers (${settings.error ?? 'ok'})`)
check(JSON.stringify(settings.settings) === JSON.stringify(expectedSettings), `the canned values are parsed (${JSON.stringify(settings.settings)})`)

process.env.FAIL_SETTINGS = '1'
const failedSettings = await invoke('device.settings', { serial: 'FAKE' })
check(failedSettings.ok === false && /font_scale/.test(failedSettings.error ?? ''), 'a failed read is an error, not a fabricated default')
delete process.env.FAIL_SETTINGS

/**
 * Run one device.set and assert both the answer and the command it issued.
 * @param {object} params - `{key, value}`.
 * @param {string} expected - the device-side shell command, without `-s <serial>`.
 * @param {string} label - the assertion's message.
 * @returns {Promise<object>} the answer.
 */
async function setAndCheck(params, expected, label) {
  const offset = calls().length
  const result = await invoke('device.set', { serial: 'FAKE', ...params })
  const issued = callsSince(offset)
  check(result.ok === true && result.key === params.key, `${label} succeeds`)
  check(issued.includes(`-s FAKE shell ${expected}`), `${label} issues "${expected}"`)
  return result
}

await setAndCheck({ key: 'nightMode', value: 'no' }, 'cmd uimode night no', 'nightMode=no')
await setAndCheck({ key: 'fontScale', value: 1.3 }, 'settings put system font_scale 1.3', 'fontScale=1.3')
await setAndCheck({ key: 'density', value: 420 }, 'wm density 420', 'density=420')
await setAndCheck({ key: 'density', value: 0 }, 'wm density reset', 'density=0 resets')
await setAndCheck({ key: 'density', value: 'reset' }, 'wm density reset', 'density="reset" resets')
await setAndCheck({ key: 'size', value: '1080x2400' }, 'wm size 1080x2400', 'size=1080x2400')
await setAndCheck({ key: 'size', value: 'reset' }, 'wm size reset', 'size reset')
{
  const offset = calls().length
  const result = await invoke('device.set', { serial: 'FAKE', key: 'animations', value: 0.5 })
  const issued = callsSince(offset)
  check(result.ok === true, 'animations=0.5 succeeds')
  check(issued.includes('-s FAKE shell settings put global window_animation_scale 0.5'), 'animations sets window_animation_scale')
  check(issued.includes('-s FAKE shell settings put global transition_animation_scale 0.5'), 'animations sets transition_animation_scale')
  check(issued.includes('-s FAKE shell settings put global animator_duration_scale 0.5'), 'animations sets animator_duration_scale')
}
{
  const result = await setAndCheck({ key: 'locale', value: 'en-US' }, 'setprop persist.sys.locale en-US', 'locale=en-US')
  check(result.note === '部分设备需要重启生效', 'locale carries the "reboot to apply" note')
}
await setAndCheck({ key: 'stayAwake', value: true }, 'settings put global stay_on_while_plugged_in 7', 'stayAwake=true')
await setAndCheck({ key: 'stayAwake', value: false }, 'settings put global stay_on_while_plugged_in 0', 'stayAwake=false')
await setAndCheck({ key: 'rotation', value: 'auto' }, 'settings put system accelerometer_rotation 1', 'rotation=auto')
{
  const offset = calls().length
  const result = await invoke('device.set', { serial: 'FAKE', key: 'rotation', value: 1 })
  const issued = callsSince(offset)
  check(result.ok === true, 'rotation=1 succeeds')
  check(issued.includes('-s FAKE shell settings put system accelerometer_rotation 0'), 'rotation=1 pins the orientation')
  check(issued.includes('-s FAKE shell settings put system user_rotation 1'), 'rotation=1 sets user_rotation')
}

/**
 * Assert a device.set is refused before any adb call.
 * @param {object} params - `{key, value}`.
 * @param {string} label - the assertion's message.
 */
async function refused(params, label) {
  const before = calls()
  const result = await invoke('device.set', { serial: 'FAKE', ...params })
  check(result.ok === false && typeof result.error === 'string' && result.error.length > 0, `${label} is refused with a message`)
  check(calls() === before, `${label} issues no adb command`)
}
await refused({ key: 'nope', value: 1 }, 'an unknown key')
await refused({ key: 'fontScale', value: 5 }, 'fontScale=5')
await refused({ key: 'density', value: 50 }, 'density=50')
await refused({ key: 'size', value: 'huge' }, 'size=huge')
await refused({ key: 'animations', value: 3 }, 'animations=3')
await refused({ key: 'locale', value: 'not a tag!' }, 'an invalid locale')
await refused({ key: 'stayAwake', value: 'maybe' }, 'stayAwake="maybe"')
await refused({ key: 'rotation', value: 9 }, 'rotation=9')
await refused({ key: 'nightMode', value: 'bogus' }, 'nightMode=bogus')

// ------------------------------------------------------------------ recording

const recordStart = await invoke('record.start', { serial: 'FAKE' })
check(recordStart.ok === true && typeof recordStart.at === 'number', 'record.start starts a detached recording')
check(calls().includes('-s FAKE shell (screenrecord --output-format=h264 --bit-rate 8000000 /data/local/tmp/dsh-rec-'), 'the recorder writes an MP4 to /data/local/tmp')
const recordAgain = await invoke('record.start', { serial: 'FAKE' })
check(recordAgain.ok === true && recordAgain.already === true, 'a second record.start reports already recording')

const recordStop = await invoke('record.stop', { serial: 'FAKE' })
check(recordStop.ok === true, `record.stop pulls the file (${recordStop.error ?? 'ok'})`)
check(recordStop.path?.endsWith('.mp4') && existsSync(recordStop.path), 'the recording exists on the host')
check(recordStop.bytes === FIXTURE_BYTES, `the pulled file has its bytes (${recordStop.bytes}/${FIXTURE_BYTES})`)
check(typeof recordStop.seconds === 'number' && recordStop.seconds >= 0, `the duration is reported (${recordStop.seconds}s)`)
check(calls().includes('-s FAKE shell pkill -INT screenrecord'), 'record.stop interrupts the recorder so the MP4 trailer is written')
check(calls().includes('-s FAKE pull /data/local/tmp/dsh-rec-'), 'record.stop pulls the device-side file')
check(calls().includes(`-s FAKE shell rm -f /data/local/tmp/dsh-rec-`), 'record.stop removes the device-side file')
if (recordStop.path !== undefined) unlinkSync(recordStop.path)

const noRecording = await invoke('record.stop', { serial: 'FAKE' })
check(noRecording.ok === false && typeof noRecording.error === 'string', 'record.stop with nothing recording answers a clear error')

// -------------------------------------------------------------- wake on attach

const { DeviceStream } = await import('../lib/stream.js')
const quiet = { info() {}, warn() {} }
const sleeper = new DeviceStream({ serial: 'WAKE1', logger: quiet })
// The wake is what is under test; the encoder must not be spawned here.
sleeper.start = async () => {}
const detach = sleeper.attach({ sendBytes() {}, sendJson() {}, close() {} })
check(typeof detach === 'function' && sleeper.subscribers.size === 1, 'attach subscribes synchronously: the wake does not block it')
check(await waitUntil(() => calls().includes('-s WAKE1 shell dumpsys power')), 'attach asks the device whether it is awake')
check(await waitUntil(() => calls().includes('-s WAKE1 shell input keyevent KEYCODE_WAKEUP')), 'a dozing device is woken with KEYCODE_WAKEUP')
check(calls().includes('-s WAKE1 shell wm dismiss-keyguard'), 'the keyguard is dismissed after waking')
sleeper.attach({ sendBytes() {}, sendJson() {}, close() {} })
await sleep(300)
const wakeCount = calls().split('-s WAKE1 shell input keyevent KEYCODE_WAKEUP').length - 1
check(wakeCount === 1, `a second attach does not wake again (${wakeCount})`)

process.env.WAKE_AWAKE = '1'
const awakeStream = new DeviceStream({ serial: 'WAKE2', logger: quiet })
awakeStream.start = async () => {}
awakeStream.attach({ sendBytes() {}, sendJson() {}, close() {} })
check(await waitUntil(() => calls().includes('-s WAKE2 shell dumpsys power')), 'attach reads the power state on an awake device too')
await sleep(300)
check(!calls().includes('-s WAKE2 shell input keyevent'), 'an already-awake device is not woken again')
delete process.env.WAKE_AWAKE
sleeper.dispose('test')
awakeStream.dispose('test')

// ---------------------------------------------------- adb stale-state recovery

const HOST = '192.168.1.50:5555'
const recovery = await invoke('wireless.connect', { host: HOST })
check(recovery.ok === true && recovery.serial === HOST, `wireless.connect recovers a stale adb server (${recovery.error ?? 'ok'})`)
const afterRecovery = calls()
check(afterRecovery.includes('kill-server'), 'the recovery runs adb kill-server')
check(afterRecovery.includes('start-server'), 'the recovery runs adb start-server')
const connectAttempts = afterRecovery.split('\n').filter((line) => line === `connect ${HOST}`)
check(connectAttempts.length === 2, `the connect is retried exactly once (${connectAttempts.length} attempts)`)
check(
  afterRecovery.indexOf('kill-server') < afterRecovery.lastIndexOf(`connect ${HOST}`),
  'the retry happens after the server restart',
)

// ------------------------------------------------------------------- teardown

server.close()
for (const dispose of [...disposers].reverse()) {
  try {
    dispose()
  } catch {
    /* teardown is best effort */
  }
}
rmSync(dir, { recursive: true, force: true })

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
