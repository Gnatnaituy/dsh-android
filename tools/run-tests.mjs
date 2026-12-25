#!/usr/bin/env node
/**
 * Run every suite in order, with a timeout per suite.
 *
 * The plain `a && b && c` chain had one bad property: a single suite that hangs —
 * a headless browser waiting on a port, an adb call that never returns — takes the
 * whole run with it and says nothing about where. Here each suite gets its own
 * timeout and its name is printed before it starts, so the output alone identifies
 * the one that stalled. Everything still runs when one fails, which also means a
 * single run reports every failure rather than the first.
 */
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Order matters only for readability: cheap and device-free suites come first. */
const SUITES = [
  ['annexb', ['test/fixtures/stream.h264']],
  ['websocket', []],
  ['host', []],
  ['host-dev', []],
  ['mdns', []],
  ['device-list', []],
  ['tools', []],
  ['tools-fake-adb', []],
  ['tools-dev', []],
  ['tools-ondemand', []],
  ['http-stream', []],
  ['stream-lifecycle', []],
  ['encoder-lifecycle', []],
  ['fit-size', []],
  ['stream-width', []],
  ['fit-render', []],
  ['toolbar-layout', []],
  ['menu-width', []],
  ['wheel-scroll', []],
  ['wheel-render', []],
  ['decoder-budget', []],
  ['decoder-config', []],
  ['latency-stamp', []],
  ['keyframe-gate', []],
  ['visibility', []],
  ['details', []],
  ['device-actions', []],
  ['client-dev', []],
  ['pinch', []],
  ['transport-switch', []],
  ['dim-screen', []],
  ['wireless', []],
  ['input-path', []],
  ['drag-path', []],
  ['injector', []],
]

const only = (() => {
  const at = process.argv.indexOf('--only')
  return at === -1 ? '' : String(process.argv[at + 1] ?? '')
})()

const timeoutMs = Number(process.env.TEST_TIMEOUT_MS ?? 240_000)
const selected = only === '' ? SUITES : SUITES.filter(([name]) => name.includes(only))
if (selected.length === 0) {
  console.error(`没有匹配 "${only}" 的测试套件`)
  process.exit(2)
}

/** Run one suite and resolve to its outcome. */
function runSuite(name, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join('test', `${name}.test.mjs`), ...args], {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }, timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      console.error(`\n✗ ${name}: 无法启动（${error.message}）`)
      resolve({ name, ok: false })
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        console.error(`\n✗ ${name}: 超过 ${Math.round(timeoutMs / 1000)}s 未结束，已终止`)
        resolve({ name, ok: false })
        return
      }
      resolve({ name, ok: code === 0, code, signal })
    })
  })
}

const started = Date.now()
const results = []
for (const [index, [name, args]] of selected.entries()) {
  console.log(`\n== ${name} (${index + 1}/${selected.length}) ==`)
  const result = await runSuite(name, args)
  results.push(result)
}

const failed = results.filter((result) => result.ok === false)
console.log(
  `\n${results.length - failed.length}/${results.length} 套通过，用时 ${Math.round((Date.now() - started) / 1000)}s`,
)
if (failed.length > 0) {
  console.log(`失败：${failed.map((result) => result.name).join('、')}`)
}
process.exit(failed.length === 0 ? 0 : 1)
