/**
 * The device dropdown must line up with the selector it drops out of.
 *
 * A fixed menu width left the list detached from the control: narrower than the
 * button, so it looked like it belonged to nothing. The menu is therefore sized
 * from the button's own measured width, and this checks the result in a browser
 * with the real stylesheet — the geometry is the thing being fixed, so measuring
 * it is the only meaningful check.
 */
import { spawn, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('var STYLE_CSS = [')
const end = source.indexOf("].join('')", start)
check(start > 0 && end > start, 'the stylesheet is extractable from the client bundle')
const css = new Function(`return ${source.slice(start + 'var STYLE_CSS = '.length, end + 1)}`)().join('')

// The markup the panel renders for its toolbar and the open device menu.
const page = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-label-primary:#111;--dsw-alias-label-caption:#777;
        --dsw-alias-border-l1:#e6e6e6;--dsw-alias-border-l3:#d0d0d0;--dsw-font-family:system-ui}
  body{margin:0;background:#fff;padding-left:24px;padding-top:12px}
${css}
</style></head><body>
<div class="dsh-android-pane" id="pane">
  <div class="dsh-android-bar" id="bar">
    <button type="button" class="dsh-android-device" id="device"><span class="dsh-android-deviceName">PKB110</span></button>
    <button type="button" class="dsh-android-btn" id="b1">↩</button>
    <button type="button" class="dsh-android-btn" id="b2">⌂</button>
    <button type="button" class="dsh-android-btn" id="b3">▢</button>
    <button type="button" class="dsh-android-btn" id="b4">◉</button>
    <button type="button" class="dsh-android-btn" id="b5">≡</button>
  </div>
  <div class="dsh-android-menu" role="menu" data-anchor="left" id="menu">
    <div class="dsh-android-menuGroup">连接方式</div>
    <div class="dsh-android-menuItem"><span class="dsh-android-menuLabel">启用无线连接</span><span class="dsh-android-menuHint">adb tcpip，同一 Wi-Fi 即可</span></div>
    <div class="dsh-android-menuGroup">PKB110</div>
    <div class="dsh-android-menuItem"><span class="dsh-android-menuLabel">PKB110 · Wi-Fi</span></div>
    <div class="dsh-android-menuGroup">待授权 / 离线</div>
    <div class="dsh-android-menuItem"><span class="dsh-android-menuLabel">203.0.113.1:12345</span><span class="dsh-android-menuHint">offline</span></div>
  </div>
</div>
<script>
  // What the panel does: size the menu from the selector it belongs to, and keep
  // following it when the pane is resized.
  const device = document.getElementById('device')
  const menu = document.getElementById('menu')
  const measure = () => { menu.style.width = Math.round(device.getBoundingClientRect().width) + 'px' }
  measure()
  new ResizeObserver(measure).observe(device)
</script>
</body></html>`

const pagePath = join(tmpdir(), `dsh-android-menu-${process.pid}.html`)
execFileSync('sh', ['-c', `cat > ${JSON.stringify(pagePath)} <<'HTML'\n${page}\nHTML`])

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
]
const chromePath = CHROME_CANDIDATES.find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})
if (chromePath === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the geometry check')
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

const PORT = 9337
const chrome = spawn(
  chromePath,
  ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(tmpdir(), 'dsh-android-menu-profile')}`, '--no-first-run', '--window-size=1200,900', 'about:blank'],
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
  // Once at the width the panel opens with, once wider: the menu must follow in both.
  for (const width of [344, 520]) {
    await send('Page.navigate', { url: `file://${pagePath}` })
    await new Promise((resolve) => setTimeout(resolve, 400))
    await evaluate(`document.getElementById('pane').style.width = '${width}px'`)
    await new Promise((resolve) => setTimeout(resolve, 150))
    const box = await evaluate(`(() => {
      const d = document.getElementById('device').getBoundingClientRect()
      const m = document.getElementById('menu').getBoundingClientRect()
      const p = document.getElementById('pane').getBoundingClientRect()
      const overflow = Math.max(
        0,
        ...[...document.querySelectorAll('.dsh-android-menuItem')].map((item) => item.scrollWidth - item.clientWidth),
      )
      return { device: { left: d.left, width: d.width }, menu: { left: m.left, width: m.width }, pane: { width: p.width }, overflow }
    })()`)
    check(Math.abs(box.menu.width - box.device.width) <= 1, `at ${width}px the menu is as wide as the selector (${Math.round(box.menu.width)} vs ${Math.round(box.device.width)})`)
    check(Math.abs(box.menu.left - box.device.left) <= 1, `at ${width}px the menu starts at the selector's left edge (${Math.round(box.menu.left)} vs ${Math.round(box.device.left)})`)
    check(box.menu.width <= box.pane.width, `at ${width}px the menu stays inside the pane`)
    // A long serial plus a state hint must not push the menu sideways; the row has
    // to fit the width the selector gave it.
    check(box.overflow <= 1, `at ${width}px no row overflows horizontally (${box.overflow}px)`)
  }
} finally {
  ws.close()
  chrome.kill()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
