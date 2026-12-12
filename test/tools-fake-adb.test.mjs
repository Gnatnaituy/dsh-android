/**
 * Drive the real agent tools against a stub adb.
 *
 * The tool layer is where a wrong answer is most expensive: the model reasons on
 * whatever a tool returns. These tests exist because a review found tools that
 * turned a failed adb call into a confident "not installed", "not running" or an
 * empty log — and because nothing at all imported `lib/tools.js`.
 *
 * The stub answers the exact commands the tools issue; `ADB` is honoured by the
 * resolver, so no phone is needed.
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-android-fake-adb-'))
const adbPath = join(dir, 'adb')
const callsPath = join(dir, 'calls.log')

/** The stub. `FAIL_MATCH` makes matching commands exit non-zero, to test error paths. */
const stub = `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(callsPath)}
CMD="$*"
case "$CMD" in
  *"devices -l"*)
    echo "List of devices attached"
    echo "192.168.31.253:5555       device product:PKB110 model:PKB110 device:PKB110 transport_id:1"
    exit 0 ;;
  *"getprop ro.product.model"*)
    echo PKB110; echo 17; echo 37; exit 0 ;;
  *"wm size"*) echo "Physical size: 1256x2760"; exit 0 ;;
  *"pidof -s com.example"*) echo 4321; exit 0 ;;
  *"pm list packages com.example"*)
    ${'$'}{FAIL_PM:+exit 1}
    echo "package:com.example"; exit 0 ;;
  *"dumpsys package com.example"*)
    ${'$'}{FAIL_DUMPSYS:+exit 1}
    echo "  versionName=1.2.3"
    echo "  versionCode=42 minSdk=34 targetSdk=37"
    echo "  dataDir=/data/user/0/com.example"
    echo "  codePath=/data/app/com.example"
    exit 0 ;;
  *"dumpsys meminfo com.example"*)
    ${'$'}{FAIL_MEMINFO:+exit 1}
    echo "TOTAL PSS:       123456"
    echo "App Summary"
    echo "           Java Heap:    25220"
    exit 0 ;;
  *"uiautomator dump"*) echo "UI hierchary dumped to: /sdcard/dsh-ui.xml"; exit 0 ;;
  *"cat /sdcard/dsh-ui.xml"*)
    echo "<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation=\\"0\\"><node class=\\"android.widget.Button\\" text=\\"允许\\" resource-id=\\"android:id/button1\\" bounds=\\"[100,200][400,300]\\" clickable=\\"true\\"/><node class=\\"android.widget.Button\\" text=\\"允许\\" resource-id=\\"\\" bounds=\\"[100,400][400,500]\\" clickable=\\"true\\"/></hierarchy>"
    exit 0 ;;
  *"logcat"*)
    NOW=${'$'}(date +%s)
    echo " ${'$'}((NOW - 5)).123  1000  1000 I ActivityManager: recent line"
    echo " ${'$'}((NOW - 400)).456  1000  1000 I ActivityManager: old line"
    exit 0 ;;
  *"exec-out screencap -p"*) printf '\\211PNG\\r\\n\\032\\n'; exit 0 ;;
esac
exit 0
`
writeFileSync(adbPath, stub)
chmodSync(adbPath, 0o755)
process.env.ADB = adbPath
process.env.ANDROID_SERIAL = '192.168.31.253:5555'

const calls = () => (existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '')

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
  getActiveSerial: () => '192.168.31.253:5555',
  log: { info() {}, warn() {} },
})

const run = (name, args = {}) => definitions.get(name).execute(args)

// --------------------------------------------------------------- honest answers
const info = await run('android_app_info', { package_name: 'com.example' })
check(info.ok === true && info.installed === true && info.versionName === '1.2.3', 'app_info reads the dump')
check(info.running === true && info.pid === 4321, 'app_info reports the running process')

process.env.FAIL_PM = '1'
const pmFailed = await run('android_app_info', { package_name: 'com.example' })
check(pmFailed.ok === false && pmFailed.error.includes('无法查询'), 'a failed pm listing is an error, not "installed: false"')
delete process.env.FAIL_PM

process.env.FAIL_MEMINFO = '1'
const memFailed = await run('android_meminfo', { package_name: 'com.example' })
check(memFailed.ok === false && memFailed.error.includes('无法读取'), 'a failed meminfo is an error, not a null measurement')
delete process.env.FAIL_MEMINFO

const mem = await run('android_meminfo', { package_name: 'com.example' })
check(mem.ok === true && mem.totalPssKb === 123456 && mem.summary.javaHeapKb === 25220, 'meminfo parses TOTAL PSS and the summary')

// --------------------------------------------------------------------- logcat
const logs = await run('android_logs', { duration: '2m' })
check(logs.ok === true && logs.text.includes('recent line'), 'snapshot keeps a line inside the window')
check(!logs.text.includes('old line'), 'snapshot drops a line outside the window')
check(logs.buffer === 'main+system+crash', 'the default buffers include crash')
check(calls().includes('-v epoch'), 'logcat timestamps are epoch-based, not host-timezone based')

const badGrep = await run('android_logs', { grep: '([unclosed' })
check(badGrep.ok === false && badGrep.error.includes('正则'), 'an invalid grep is reported, not silently ignored')

// ------------------------------------------------------------------ screenshot
const shot = await run('android_screenshot')
check(shot.ok === true && typeof shot.path === 'string' && shot.path.endsWith('.png'), 'screenshot returns a file path')
check(shot.path !== undefined && existsSync(shot.path), 'the screenshot file exists')
check(JSON.stringify(shot).length < 5000, `the result stays small (${JSON.stringify(shot).length} bytes)`)

// -------------------------------------------------------- ambiguous tap refusal
const tap = await run('android_tap_element', { label: '允许' })
check(tap.ok === false && Array.isArray(tap.candidates) && tap.candidates.length === 2, `two matching controls are refused, not guessed (${tap.error?.slice(0, 24)}…)`)
check(!calls().includes('input tap'), 'nothing was tapped when the match was ambiguous')

rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
