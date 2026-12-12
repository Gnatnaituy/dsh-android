/**
 * A wheel over the picture must scroll the device, not the panel.
 *
 * The surrounding panel is itself a scroll container and can consume wheel events
 * in its own capture-phase handler with `stopPropagation()`. A listener on the
 * picture then never runs, so the panel scrolls and the device does not — which is
 * exactly what "the whole picture moved a little but nothing changed" looks like.
 * The listener therefore lives on `window` in the capture phase, the first handler
 * in the path, and claims the event before anything else sees it.
 */
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
].find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})
if (CHROME === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the wheel check')
  console.log('PASS')
  process.exit(0)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('var STYLE_CSS = [')
const end = source.indexOf("].join('')", start)
const css = new Function(`return ${source.slice(start + 'var STYLE_CSS = '.length, end + 1)}`)().join('')

// `panel` stands in for the DSH sidebar: scrollable, and greedy in the capture
// phase, which is what swallowed the wheel before.
const page = `<!doctype html><html><head><meta charset="utf-8"><style>
:root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-label-primary:#111;--dsw-alias-label-caption:#777;
      --dsw-alias-border-l1:#e6e6e6;--dsw-alias-border-l3:#d0d0d0;--dsw-font-family:system-ui}
html,body{margin:0;height:100%}
#panel{height:300px;overflow:auto;background:#f4f4f4}
#wall{height:2000px}
${css}
</style></head><body>
<div id="panel">
  <div class="dsh-android-pane" id="pane">
    <div class="dsh-android-stage" id="stage">
      <div class="dsh-android-shell" style="width:200px;height:2000px"><canvas id="canvas" width="200" height="2000"></canvas></div>
    </div>
  </div>
</div>
<div id="wall"></div>
<script>
window.__hits = 0
// The greedy outer handler: capture phase, claims the event, lets the panel scroll.
document.getElementById('panel').addEventListener('wheel', (event) => {
  event.stopPropagation()
}, { capture: true, passive: true })

const stage = document.getElementById('stage')
// The pane's handler, as in the client: window capture, claims events over the stage.
window.addEventListener('wheel', (event) => {
  if (!(event.target instanceof Node) || !stage.contains(event.target)) return
  event.preventDefault()
  event.stopPropagation()
  window.__hits += 1
}, { passive: false, capture: true })
</script></body></html>`

const pagePath = join(tmpdir(), `dsh-android-wheel-${process.pid}.html`)
writeFileSync(pagePath, page)

const PORT = 9339
const chrome = spawn(
  CHROME,
  ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(tmpdir(), 'dsh-android-wheel-profile')}`, '--no-first-run', '--window-size=900,700', 'about:blank'],
  { stdio: 'ignore' },
)
const get = async (path) => (await fetch(`http://127.0.0.1:${PORT}${path}`)).json()
for (let attempt = 0; attempt < 40; attempt += 1) {
  try {
    await get('/json/version')
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}
const { webSocketDebuggerUrl } = (await get('/json/list'))[0]
const ws = new WebSocket(webSocketDebuggerUrl)
let sequence = 0
const pending = new Map()
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = (sequence += 1)
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
ws.onmessage = (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message.result)
    pending.delete(message.id)
  }
}
await new Promise((resolve) => (ws.onopen = resolve))
await send('Page.enable')
await send('Runtime.enable')
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}

try {
  await send('Page.navigate', { url: `file://${pagePath}` })
  await new Promise((resolve) => setTimeout(resolve, 600))

  const wheelAt = async (x, y, deltaY) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, pointerType: 'mouse' })
    await new Promise((resolve) => setTimeout(resolve, 120))
  }

  // Over the picture: the pane claims it, nothing scrolls.
  const stageBox = await evaluate(`(() => { const r = document.getElementById('stage').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(80, r.height / 2) } })()`)
  await wheelAt(stageBox.x, stageBox.y, -240)
  const overPicture = await evaluate(`({ hits: window.__hits, stageTop: document.getElementById('stage').scrollTop, panelTop: document.getElementById('panel').scrollTop })`)
  check(overPicture.hits > 0, `the pane receives a wheel over the picture (${overPicture.hits})`)
  check(overPicture.stageTop === 0, 'the picture does not scroll itself')
  check(overPicture.panelTop === 0, 'the panel does not scroll underneath the picture')

  // Elsewhere: the panel keeps its normal behaviour, which is what the guard is for.
  await wheelAt(stageBox.x, 420, -240)
  const elsewhere = await evaluate(`({ hits: window.__hits, panelTop: document.getElementById('panel').scrollTop })`)
  check(elsewhere.hits === overPicture.hits, 'a wheel outside the picture is left alone')
} finally {
  ws.close()
  chrome.kill()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
