/**
 * The development-facing agent tools: file transfer, raw shell, package
 * install/uninstall, port forwarding, device settings, frame stats, perfetto
 * capture, screen recording, and non-ASCII input through ADBKeyboard.
 *
 * A stub `adb` on `$ADB` answers the exact commands the tools issue, so this
 * suite runs without a phone and — more importantly — can assert *what was
 * sent*: a port map with the wrong argument order, a settings write that landed
 * on the wrong namespace, or a destructive shell command that was merely warned
 * about would all look fine on a device that is not there.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-android-dev-'))
const stateDir = join(dir, 'state')
mkdirSync(stateDir)
const markerPath = join(dir, 'recording.marker')
const callsPath = join(dir, 'calls.log')
const adbPath = join(dir, 'adb')
// Every stub `pull` delivers this payload, so bytes/size assertions have one truth.
const deviceFile = join(dir, 'device-payload.bin')
writeFileSync(deviceFile, Buffer.alloc(2048, 0x41))
const payloadSize = statSync(deviceFile).size

const quoted = (value) => JSON.stringify(value)

/** The stub. `FAIL_*` / `*_BAD` environment switches reach it through the spawn. */
const stub = `#!/bin/sh
printf '%s\\n' "$*" >> ${quoted(callsPath)}
STATE=${quoted(stateDir)}
MARKER=${quoted(markerPath)}
FIXTURE=${quoted(deviceFile)}
case "$*" in
  *"version"*)
    echo "Android Debug Bridge version 1.0.41"
    exit 0 ;;
  *"devices -l"*)
    echo "List of devices attached"
    echo "fake-serial              device product:fake model:Fake device:fake transport_id:1"
    exit 0 ;;
  *"getprop ro.product.model"*)
    echo fake
    echo 14
    echo 34
    exit 0 ;;
  *"pm list packages"*)
    case "$*" in
      *has-adbkeyboard*) echo "package:com.android.adbkeyboard" ;;
    esac
    echo "package:com.example"
    exit 0 ;;
  *"pull "*)
    if [ -n "$FAIL_PULL" ]; then
      echo "adb: error: failed to stat remote object: No such file or directory" >&2
      exit 1
    fi
    for last; do :; done
    cp "$FIXTURE" "$last"
    echo "1 file pulled, 0 skipped."
    exit 0 ;;
  *"push "*)
    if [ -n "$FAIL_PUSH" ]; then
      echo "adb: error: failed to copy: remote destination does not exist" >&2
      exit 1
    fi
    echo "1 file pushed, 0 skipped."
    exit 0 ;;
  *"uninstall "*)
    if [ -n "$FAIL_UNINSTALL" ]; then
      echo "Failure [DELETE_FAILED_INTERNAL_ERROR]"
      exit 1
    fi
    echo "Success"
    exit 0 ;;
  *"install "*)
    if [ -n "$FAIL_INSTALL" ]; then
      echo "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]"
      exit 1
    fi
    echo "Performing Streamed Install"
    echo "Success"
    exit 0 ;;
  *"forward --remove "*)
    if [ -n "$FAIL_FORWARD_REMOVE" ]; then
      echo "error: listener 'tcp:8080' not found" >&2
      exit 1
    fi
    exit 0 ;;
  *"reverse --remove "*)
    exit 0 ;;
  *"forward --list"*)
    echo "fake-serial tcp:8080 tcp:9090"
    exit 0 ;;
  *"reverse --list"*)
    echo "fake-serial tcp:9090 tcp:8080"
    exit 0 ;;
  *"forward tcp:"*)
    exit 0 ;;
  *"reverse tcp:"*)
    exit 0 ;;
  *"cmd uimode night yes"*)
    echo "Night mode: yes"
    exit 0 ;;
  *"cmd uimode night no"*)
    echo "Night mode: no"
    exit 0 ;;
  *"cmd uimode night"*)
    echo "Night mode: auto"
    exit 0 ;;
  *"settings get system font_scale"*)
    if [ -n "$FAIL_FONTSCALE" ]; then exit 1; fi
    echo "1.0"
    exit 0 ;;
  *"settings put system font_scale "*)
    exit 0 ;;
  *"wm density reset"*)
    exit 0 ;;
  *"wm density "*)
    exit 0 ;;
  *"wm density"*)
    echo "Physical density: 420"
    echo "Override density: 480"
    exit 0 ;;
  *"wm size reset"*)
    exit 0 ;;
  *"wm size "*)
    exit 0 ;;
  *"wm size"*)
    echo "Physical size: 1080x2400"
    exit 0 ;;
  *"settings get global window_animation_scale"*)
    echo "1.0"
    exit 0 ;;
  *"settings put global window_animation_scale "*)
    exit 0 ;;
  *"settings get global transition_animation_scale"*)
    echo "1.0"
    exit 0 ;;
  *"settings put global transition_animation_scale "*)
    exit 0 ;;
  *"settings get global animator_duration_scale"*)
    echo "1.0"
    exit 0 ;;
  *"settings put global animator_duration_scale "*)
    exit 0 ;;
  *"settings get global stay_on_while_plugged_in"*)
    echo "0"
    exit 0 ;;
  *"settings put global stay_on_while_plugged_in "*)
    exit 0 ;;
  *"settings get system accelerometer_rotation"*)
    echo "1"
    exit 0 ;;
  *"settings put system accelerometer_rotation "*)
    exit 0 ;;
  *"settings get system user_rotation"*)
    echo "0"
    exit 0 ;;
  *"settings put system user_rotation "*)
    exit 0 ;;
  *"setprop persist.sys.locale "*)
    for last; do :; done
    printf '%s' "$last" | awk '{print $NF}' > "$STATE/locale"
    exit 0 ;;
  *"getprop persist.sys.locale"*)
    if [ -f "$STATE/locale" ]; then cat "$STATE/locale"; else echo "en-US"; fi
    exit 0 ;;
  *"dumpsys gfxinfo "*)
    if [ -n "$GFXINFO_BAD" ]; then
      echo "No process found for com.example"
      exit 0
    fi
    if [ -n "$FAIL_GFXINFO" ]; then
      echo "dumpsys: can't find service gfxinfo" >&2
      exit 1
    fi
    echo "Applications Graphics Acceleration Info:"
    echo "Total frames rendered: 1000"
    echo "Janky frames: 50 (5.00%)"
    echo "90th percentile: 9ms"
    echo "95th percentile: 14ms"
    echo "99th percentile: 28ms"
    exit 0 ;;
  *"perfetto -o "*)
    if [ -n "$PERFETTO_MISSING" ]; then
      echo "/system/bin/sh: perfetto: not found" >&2
      exit 127
    fi
    exit 0 ;;
  *"ps -A"*)
    if [ -f "$MARKER" ]; then
      echo "shell 2323 1 1234 5678 0 0 S screenrecord"
    fi
    echo "root 1 0 1234 5678 0 0 S init"
    exit 0 ;;
  *"pkill -INT screenrecord"*)
    rm -f "$MARKER"
    exit 0 ;;
  *"screenrecord"*)
    touch "$MARKER"
    exit 0 ;;
  *"shell echo hi"*)
    echo "hi"
    exit 0 ;;
  *"shell false"*)
    exit 7 ;;
  *"shell big"*)
    awk 'BEGIN{for(i=0;i<200000;i++)printf "x"}'
    exit 0 ;;
  *"am broadcast -a ADB_INPUT_B64"*)
    echo "Broadcast completed: result=0"
    exit 0 ;;
  *)
    exit 0 ;;
esac
`
writeFileSync(adbPath, stub)
chmodSync(adbPath, 0o755)
process.env.ADB = adbPath

const calls = () => (existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '')
const resetCalls = () => writeFileSync(callsPath, '')

// Collect the registered definitions without a real DSH tool service.
const definitions = new Map()
const tools = {
  register(definition) {
    definitions.set(definition.name, definition)
    return () => {}
  },
}
const { registerTools } = await import('../lib/tools.js')
registerTools(tools, {
  streamFor: async () => ({ start: async () => {}, stop: () => {}, dispose: () => {}, snapshot: () => ({ running: true, subscribers: 1 }) }),
  getActiveSerial: () => 'fake-serial',
  log: { info() {}, warn() {} },
})
const { inputText, prepareInputText } = await import('../lib/device-ops.js')

const run = (name, args = {}) => definitions.get(name).execute(args)
const threw = async (work) => {
  try {
    await work()
    return ''
  } catch (error) {
    return String(error && error.message ? error.message : error)
  }
}

// New tools are added to the same definitions map the on-demand loader sees.
const NEW_TOOLS = [
  'android_pull',
  'android_push',
  'android_shell',
  'android_install',
  'android_uninstall',
  'android_port_forward',
  'android_device_settings',
  'android_gfxinfo',
  'android_perfetto',
  'android_screen_record',
]
check(NEW_TOOLS.every((name) => definitions.has(name)), 'all ten development tools are registered')

// ------------------------------------------------------------------ pull/push
const pulled = await run('android_pull', { remote_path: '/sdcard/Download/report.txt' })
check(pulled.ok === true && pulled.remote_path === '/sdcard/Download/report.txt', 'pull reports the remote path it was asked for')
check(pulled.bytes === payloadSize && existsSync(pulled.path), 'pull writes a real local file and stats its size')
check(typeof pulled.path === 'string' && pulled.path.startsWith(tmpdir()), 'the default local path lives under os.tmpdir()')
check(calls().includes('pull /sdcard/Download/report.txt'), 'pull hands both paths to adb')

const explicitLocal = join(dir, 'out', 'nested', 'report.txt')
const pulledExplicit = await run('android_pull', { remote_path: '/sdcard/Download/report.txt', local_path: explicitLocal })
check(pulledExplicit.ok === true && pulledExplicit.path === explicitLocal && existsSync(explicitLocal), 'pull creates the parent directory of an explicit local_path')

process.env.FAIL_PULL = '1'
const pullFailed = await run('android_pull', { remote_path: '/no/such/file.bin' })
delete process.env.FAIL_PULL
check(pullFailed.ok === false && pullFailed.error.includes('adb pull 失败') && pullFailed.error.includes('No such file'), 'a failed pull is ok:false with adb stderr, not an empty success')
check(!existsSync(pullFailed.path), 'a failed pull leaves no file behind')

const relativeRemote = await threw(() => run('android_pull', { remote_path: 'sdcard/Download/x' }))
check(relativeRemote.includes('绝对路径'), 'pull refuses a relative remote path')
const longRemote = await threw(() => run('android_pull', { remote_path: `/${'a'.repeat(1030)}` }))
check(longRemote.includes('过长'), 'pull refuses a remote path over 1024 characters')

const upload = join(dir, 'upload.bin')
writeFileSync(upload, 'hello-push')
const pushed = await run('android_push', { local_path: upload, remote_path: '/data/local/tmp/upload.bin' })
check(pushed.ok === true && pushed.bytes === statSync(upload).size, 'push reports the bytes it sent')
check(calls().includes(`push ${upload} /data/local/tmp/upload.bin`), 'push hands both paths to adb')

process.env.FAIL_PUSH = '1'
const pushFailed = await run('android_push', { local_path: upload, remote_path: '/nope/upload.bin' })
delete process.env.FAIL_PUSH
check(pushFailed.ok === false && pushFailed.hint.includes('父目录'), 'a failed push explains that the remote parent must exist')

const pushMissing = await threw(() => run('android_push', { local_path: join(dir, 'missing.bin'), remote_path: '/data/local/tmp/x' }))
check(pushMissing.includes('不存在'), 'push refuses a missing local file')
const pushDirectory = await threw(() => run('android_push', { local_path: dir, remote_path: '/data/local/tmp/x' }))
check(pushDirectory.includes('目录'), 'push refuses a local directory')
// Sparse file: the logical size is what the 200 MB guard sees, and no disk is spent.
const bigFile = join(dir, 'big.bin')
const bigFd = openSync(bigFile, 'w')
try {
  ftruncateSync(bigFd, 201 * 1024 * 1024)
} finally {
  closeSync(bigFd)
}
const pushBig = await threw(() => run('android_push', { local_path: bigFile, remote_path: '/data/local/tmp/big.bin' }))
rmSync(bigFile, { force: true })
check(pushBig.includes('过大') && pushBig.includes('201.0 MB'), 'push refuses a file over 200 MB and reports its size')

// -------------------------------------------------------------------- shell
const shellOk = await run('android_shell', { command: 'echo hi' })
check(shellOk.ok === true && shellOk.code === 0 && shellOk.stdout.includes('hi'), 'shell returns stdout for exit code 0')
const shellExit = await run('android_shell', { command: 'false' })
check(shellExit.ok === false && shellExit.code === 7, 'shell ok follows the device exit code')
const shellBig = await run('android_shell', { command: 'big' })
check(shellBig.stdout.length === 100 * 1024 && shellBig.truncated === true, 'shell caps the output at a 100 KB tail')

resetCalls()
const destructive = []
for (const command of ['rm -rf /', 'reboot', 'reboot-bootloader', 'mkfs.ext4 /dev/block/x', 'dd if=/dev/zero of=/dev/block/x', 'pm clear com.example']) {
  const result = await run('android_shell', { command })
  if (command === 'pm clear com.example') {
    check(result.ok === true, 'pm clear is allowed: clearing one app is a normal development action')
    continue
  }
  destructive.push(result)
}
check(destructive.every((result) => result.ok === false && result.refused === true), 'destructive commands are refused with ok:false before running')
check(!calls().includes('reboot') && !calls().includes('rm -rf'), 'no destructive command ever reached adb')
check(calls().includes('pm clear com.example'), 'the allowed pm clear actually ran')

// ----------------------------------------------------------- install/uninstall
const apk = join(dir, 'app-debug.apk')
writeFileSync(apk, 'apk-bytes')
resetCalls()
const installed = await run('android_install', { apk_path: apk })
check(installed.ok === true && installed.output.includes('Success'), 'install reports Success')
check(installed.package === '' && installed.hint.includes('android_app_info'), 'install returns an empty package with a way to learn it')
check(calls().includes(`install -r ${apk}`), 'install defaults to -r (replace)')

resetCalls()
await run('android_install', { apk_path: apk, replace: false, downgrade: true, grant: true })
check(calls().includes(`install -d -g ${apk}`) && !calls().includes('install -r'), 'install maps replace/downgrade/grant to -r/-d/-g')

process.env.FAIL_INSTALL = '1'
const installFailed = await run('android_install', { apk_path: apk })
delete process.env.FAIL_INSTALL
check(installFailed.ok === false && installFailed.output.includes('VERSION_DOWNGRADE'), 'a failed install keeps adb output')
check(installFailed.hint.includes('downgrade'), 'a version-downgrade failure says what to change')

const installMissing = await threw(() => run('android_install', { apk_path: join(dir, 'missing.apk') }))
check(installMissing.includes('APK 不存在'), 'install refuses a missing APK')

const uninstalled = await run('android_uninstall', { package_name: 'com.example' })
check(uninstalled.ok === true && uninstalled.package === 'com.example' && /Success/.test(uninstalled.output), 'uninstall reports Success')
check(calls().includes('uninstall com.example'), 'uninstall names the package on the adb command line')
resetCalls()
await run('android_uninstall', { package_name: 'com.example', keep_data: true })
check(calls().includes('uninstall -k com.example'), 'keep_data maps to -k')
process.env.FAIL_UNINSTALL = '1'
const uninstallFailed = await run('android_uninstall', { package_name: 'com.example' })
delete process.env.FAIL_UNINSTALL
check(uninstallFailed.ok === false && uninstallFailed.output.includes('Failure') && uninstallFailed.hint.includes('核对包名'), 'a failed uninstall is honest and suggests checking the package name')

// ------------------------------------------------------------- port forwarding
resetCalls()
const forward = await run('android_port_forward', { action: 'add', direction: 'forward', local_port: 8080, remote_port: 9090 })
check(forward.ok === true && calls().includes('forward tcp:8080 tcp:9090'), 'forward add maps host 8080 to device 9090')
resetCalls()
const reverseDefault = await run('android_port_forward', { action: 'add', direction: 'reverse', local_port: 8080 })
check(reverseDefault.ok === true && calls().includes('reverse tcp:8080 tcp:8080'), 'reverse defaults remote_port to local_port')
resetCalls()
await run('android_port_forward', { action: 'add', direction: 'reverse', local_port: 8080, remote_port: 9090 })
check(calls().includes('reverse tcp:9090 tcp:8080'), 'reverse add puts the device port first')
resetCalls()
const removedForward = await run('android_port_forward', { action: 'remove', direction: 'forward', local_port: 8080 })
check(removedForward.ok === true && calls().includes('forward --remove tcp:8080'), 'forward remove uses the host-side listener')
resetCalls()
const removedReverse = await run('android_port_forward', { action: 'remove', direction: 'reverse', remote_port: 9090 })
check(removedReverse.ok === true && calls().includes('reverse --remove tcp:9090'), 'reverse remove uses the device-side listener')
const forwardList = await run('android_port_forward', { action: 'list' })
check(forwardList.ok === true && forwardList.entries.length === 1 && forwardList.entries[0].includes('tcp:8080'), 'forward list returns adb text lines')
const reverseList = await run('android_port_forward', { action: 'list', direction: 'reverse' })
check(reverseList.ok === true && reverseList.entries[0].includes('tcp:9090'), 'reverse list returns adb text lines')
const badPort = await threw(() => run('android_port_forward', { action: 'add', local_port: 70000 }))
check(badPort.includes('1..65535'), 'forward rejects an out-of-range port')
const missingPort = await threw(() => run('android_port_forward', { action: 'add' }))
check(missingPort.includes('local_port'), 'forward add names the missing port')
process.env.FAIL_FORWARD_REMOVE = '1'
const removeFailed = await run('android_port_forward', { action: 'remove', direction: 'forward', local_port: 8080 })
delete process.env.FAIL_FORWARD_REMOVE
check(removeFailed.ok === false && removeFailed.error.includes('not found'), 'a failed remove is ok:false with adb stderr')

// -------------------------------------------------------------- device settings
const allSettings = await run('android_device_settings')
check(allSettings.ok === true && typeof allSettings.settings === 'object', 'settings GET with no key returns the settings object')
const settings = allSettings.settings ?? {}
check(settings.nightMode === 'auto', 'GET parses the night mode line')
check(settings.fontScale === 1, 'GET coerces font_scale to a number')
check(settings.density === 480 && settings.densityOverride === 480, 'GET prefers the density override')
check(settings.size === '1080x2400' && settings.sizeOverride === null, 'GET falls back to the physical size')
check(settings.animations.window === 1 && settings.animations.transition === 1 && settings.animations.animator === 1, 'GET reads all three animation scales')
check(settings.locale === 'en-US', 'GET reads persist.sys.locale')
check(settings.stayAwake === 0 && settings.rotation.auto === true && settings.rotation.degrees === 0, 'GET reads stay-awake and rotation')

const oneSetting = await run('android_device_settings', { key: 'fontScale' })
check(oneSetting.ok === true && oneSetting.key === 'fontScale' && oneSetting.value === 1, 'GET with only a key returns that key/value')

resetCalls()
const nightSet = await run('android_device_settings', { key: 'nightMode', value: 'yes' })
check(nightSet.ok === true && nightSet.value === 'yes' && calls().includes('cmd uimode night yes'), 'SET nightMode runs cmd uimode night')
resetCalls()
const scaleSet = await run('android_device_settings', { key: 'fontScale', value: 1.5 })
check(scaleSet.ok === true && calls().includes('settings put system font_scale 1.5'), 'SET fontScale writes the system setting')
resetCalls()
const densitySet = await run('android_device_settings', { key: 'density', value: 480 })
check(densitySet.ok === true && calls().includes('wm density 480'), 'SET density runs wm density')
resetCalls()
const densityReset = await run('android_device_settings', { key: 'density', value: 'reset' })
check(densityReset.ok === true && densityReset.value === 'reset' && calls().includes('wm density reset'), 'SET density reset runs wm density reset')
resetCalls()
const sizeSet = await run('android_device_settings', { key: 'size', value: '720x1280' })
check(sizeSet.ok === true && calls().includes('wm size 720x1280'), 'SET size runs wm size')
resetCalls()
const animationsSet = await run('android_device_settings', { key: 'animations', value: 0.5 })
const animationNames = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']
check(
  animationsSet.ok === true && animationNames.every((name) => calls().includes(`settings put global ${name} 0.5`)),
  'SET animations writes all three scales',
)
resetCalls()
const localeSet = await run('android_device_settings', { key: 'locale', value: 'fr-FR' })
check(localeSet.ok === true && localeSet.value === 'fr-FR' && typeof localeSet.note === 'string' && localeSet.note.includes('重启'), 'SET locale is verified by read-back and warns about a reboot')
check(calls().includes('setprop persist.sys.locale fr-FR'), 'SET locale runs setprop persist.sys.locale')
resetCalls()
const awakeSet = await run('android_device_settings', { key: 'stayAwake', value: true })
check(awakeSet.ok === true && awakeSet.value === 7 && calls().includes('settings put global stay_on_while_plugged_in 7'), 'SET stayAwake true writes 7')
const sleepSet = await run('android_device_settings', { key: 'stayAwake', value: false })
check(sleepSet.ok === true && sleepSet.value === 0, 'SET stayAwake false writes 0')
resetCalls()
const rotationAuto = await run('android_device_settings', { key: 'rotation', value: 'auto' })
check(rotationAuto.ok === true && calls().includes('settings put system accelerometer_rotation 1'), 'SET rotation auto enables the accelerometer')
resetCalls()
const rotation90 = await run('android_device_settings', { key: 'rotation', value: 90 })
check(
  rotation90.ok === true && calls().includes('settings put system accelerometer_rotation 0') && calls().includes('settings put system user_rotation 1'),
  'SET rotation 90 pins the accelerometer and uses user_rotation index 1',
)

const badSize = await run('android_device_settings', { key: 'size', value: 'huge' })
check(badSize.ok === false && badSize.error.includes('宽x高'), 'SET size rejects a malformed value with the accepted format')
const unknownKey = await threw(() => run('android_device_settings', { key: 'brightness' }))
check(unknownKey.includes('未知的 key'), 'an unknown settings key is refused, naming what is supported')
process.env.FAIL_FONTSCALE = '1'
const readFailed = await run('android_device_settings', { key: 'fontScale' })
delete process.env.FAIL_FONTSCALE
check(readFailed.ok === false && readFailed.error.includes('fontScale'), 'a failed settings read is ok:false, not an empty value')

// ---------------------------------------------------------------- gfxinfo
const gfx = await run('android_gfxinfo', { package_name: 'com.example' })
check(
  gfx.ok === true && gfx.summary.totalFrames === 1000 && gfx.summary.jankyFrames === 50,
  'gfxinfo parses the frame totals',
)
check(
  gfx.summary.percentile90Ms === 9 && gfx.summary.percentile95Ms === 14 && gfx.summary.percentile99Ms === 28,
  'gfxinfo parses the 90/95/99 percentile lines',
)
check(typeof gfx.text === 'string' && gfx.text.length <= 8 * 1024, 'gfxinfo keeps a bounded text tail')

process.env.GFXINFO_BAD = '1'
const gfxBad = await run('android_gfxinfo', { package_name: 'com.example' })
delete process.env.GFXINFO_BAD
check(gfxBad.ok === false && gfxBad.error.includes('Total frames rendered'), 'unparsable gfxinfo is ok:false with the reason')
check(typeof gfxBad.text === 'string' && gfxBad.text.includes('No process found'), 'unparsable gfxinfo still returns the raw tail')

process.env.FAIL_GFXINFO = '1'
const gfxFailed = await run('android_gfxinfo', { package_name: 'com.example' })
delete process.env.FAIL_GFXINFO
check(gfxFailed.ok === false && gfxFailed.error.includes('dumpsys gfxinfo 失败'), 'a failed gfxinfo command is an error')

// ---------------------------------------------------------------- perfetto
const perfetto = await run('android_perfetto', { seconds: 1 })
check(perfetto.ok === true && perfetto.seconds === 1 && typeof perfetto.path === 'string' && existsSync(perfetto.path), 'perfetto captures and pulls the trace')
check(perfetto.bytes === payloadSize, 'perfetto reports the pulled trace size')
check(calls().includes('perfetto -o /data/misc/perfetto-traces/dsh-') && calls().includes('-t 1s -b 32mb sched freq idle am wm gfx view binder_driver'), 'perfetto uses the documented command shape')
check(calls().includes('rm -f /data/misc/perfetto-traces/dsh-'), 'perfetto deletes the device-side trace after pulling')
const badSeconds = await threw(() => run('android_perfetto', { seconds: 60 }))
check(badSeconds.includes('1..30'), 'perfetto rejects a duration outside 1..30s')
const badCategories = await threw(() => run('android_perfetto', { categories: 'sched; reboot' }))
check(badCategories.includes('非法字符'), 'perfetto refuses shell metacharacters in categories')
process.env.PERFETTO_MISSING = '1'
const perfettoMissing = await run('android_perfetto', { seconds: 1 })
delete process.env.PERFETTO_MISSING
check(perfettoMissing.ok === false && perfettoMissing.error.includes('无法运行 perfetto'), 'an unavailable perfetto is reported clearly, with an alternative')

// ------------------------------------------------------------ screen record
const statusBefore = await run('android_screen_record', { action: 'status' })
check(statusBefore.ok === true && statusBefore.recording === false && statusBefore.tracked === false, 'status reports no recording yet')
const started = await run('android_screen_record', { action: 'start' })
check(started.ok === true && started.recording === true && /^\/data\/local\/tmp\/dsh-rec-.+\.mp4$/.test(started.path), 'start returns the device-side recording path')
check(calls().includes('--output-format=h264') && calls().includes('--bit-rate 8000000') && calls().includes('&)'), 'start runs screenrecord detached with the documented codec/bitrate')
const startedAgain = await run('android_screen_record', { action: 'start' })
check(startedAgain.ok === true && startedAgain.already === true && startedAgain.path === started.path, 'a second start returns the active recording with already:true')
const statusRecording = await run('android_screen_record', { action: 'status' })
check(statusRecording.ok === true && statusRecording.recording === true && statusRecording.tracked === true, 'status sees the active recorder')
const stopped = await run('android_screen_record', { action: 'stop' })
check(stopped.ok === true && existsSync(stopped.path) && stopped.bytes === payloadSize, 'stop pulls the file to a host path')
check(typeof stopped.seconds === 'number' && stopped.seconds >= 0, 'stop reports the recording duration')
check(calls().includes('pkill -INT screenrecord') && calls().includes(`rm -f ${started.path}`), 'stop interrupts the encoder and deletes the device file')
const statusAfter = await run('android_screen_record', { action: 'status' })
check(statusAfter.recording === false && statusAfter.tracked === false, 'the map is cleaned after stop')
const stopAgain = await run('android_screen_record', { action: 'stop' })
check(stopAgain.ok === false && stopAgain.error.includes('没有记录到'), 'a second stop says there is nothing tracked')

// A recording started elsewhere (the panel uses the same encoder) must not be
// mistaken for our own or silently joined.
writeFileSync(markerPath, '')
const conflict = await run('android_screen_record', { action: 'start' })
rmSync(markerPath, { force: true })
check(conflict.ok === false && conflict.error.includes('screenrecord'), 'start refuses when another recording owns the encoder')

// --------------------------------------------------------------- Chinese input
resetCalls()
await inputText('has-adbkeyboard', '中文')
const broadcast = /ADB_INPUT_B64 --es msg '([A-Za-z0-9+/=]+)'/.exec(calls())
check(broadcast !== null, 'non-ASCII input goes through the ADB_INPUT_B64 broadcast')
check(broadcast !== null && Buffer.from(broadcast[1], 'base64').toString('utf8') === '中文', 'the base64 payload decodes to the exact text')
resetCalls()
const plainError = await threw(() => inputText('plain-phone', '中文'))
check(plainError.includes('ADBKeyboard'), 'without ADBKeyboard non-ASCII input is refused with installation advice')
check(!calls().includes('ADB_INPUT_B64'), 'the refused device sent no broadcast')
resetCalls()
await inputText('plain-phone', 'hello world')
check(calls().includes("input text hello'%'sworld"), 'the strict ASCII path is unchanged (spaces still become %s)')
const prepared = await threw(() => prepareInputText('中文'))
check(prepared.includes('ADBKeyboard'), 'prepareInputText itself still refuses non-ASCII: the strict path is untouched')

rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
