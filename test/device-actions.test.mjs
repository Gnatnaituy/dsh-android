/**
 * Disconnecting and reconnecting a device from the list.
 *
 * The list only ever selected a device; there was no way to stop using one without
 * unplugging it (or waiting for the Wi-Fi link to drop and hoping). Each row now
 * carries 断开 for the device in use, and 连接 while it is disconnected by hand.
 *
 * This is a panel-level disconnect on purpose: the cable and adb transport are left
 * alone, the device stays in the list, and reconnecting does not pay for a rescan.
 */
import { launchChrome } from './chrome.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// ------------------------------------------------------------------- wiring
check(/var \[detachedSerial, setDetachedSerial\] = React\.useState\(''\)/.test(source), 'the pane remembers which device it disconnected')
check(
  /if \(detachedSerial !== '' && detachedSerial === activeSerial\) \{/.test(source),
  'a disconnected device is not reopened by the stream effect',
)
check(/setState\(\{ phase: 'detached' \}\)/.test(source), 'the pane enters a detached phase instead of "reconnecting"')
check(
  /function disconnectDevice\(serial\)[\s\S]{0,400}invoke\('stream\.stop'/.test(source),
  'disconnecting stops the encoder immediately rather than waiting for the idle timeout',
)
check(/function reconnectDevice\(\)[\s\S]{0,300}setDetachedSerial\(''\)/.test(source), 'reconnecting clears the detached state')
check(/'已手动断开'/.test(source) && /onClick: reconnectDevice/.test(source), 'the overlay explains the state and offers a way back')
check(
  /className: 'dsh-android-menuAction'/.test(source) && /connected \? '断开' : '连接'/.test(source),
  'the device row offers 断开 while connected and 连接 while detached',
)
check(
  /setDetachedSerial\(''\)\s*\n?\s*setActiveSerial\(device\.serial\)/.test(source) ||
    /setDetachedSerial\(''\)[\s\S]{0,120}setActiveSerial\(device\.serial\)/.test(source),
  'selecting a device clears any manual disconnection',
)

// ----------------------------------------------------------------- geometry
const start = source.indexOf('var STYLE_CSS = [')
const end = source.indexOf("].join('')", start)
const css = new Function(`return ${source.slice(start + 'var STYLE_CSS = '.length, end + 1)}`)().join('')

const page = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#eee;--dsw-alias-label-primary:#111;
        --dsw-alias-label-caption:#777;--dsw-alias-border-l1:#e6e6e6;--dsw-alias-border-l3:#d0d0d0;
        --dsw-alias-state-business-primary:#2563eb;--dsw-alias-interactive-bg-hover:#f2f2f2}
  body{margin:0;background:#fff;padding:12px}
${css}
</style></head><body>
<div class="dsh-android-menu" id="menu" role="menu" data-anchor="left" style="position:static">
  <div class="dsh-android-menuItem" id="row" data-selected="true" role="button" tabindex="0">
    <span class="dsh-android-check" aria-hidden="true">✓</span>
    <span class="dsh-android-menuLabel">PKB110 · Wi-Fi</span>
    <button type="button" class="dsh-android-menuAction" id="action">断开</button>
  </div>
  <div class="dsh-android-menuItem">
    <span class="dsh-android-check" aria-hidden="true">✓</span>
    <span class="dsh-android-menuLabel">PKB110 · USB</span>
  </div>
</div>
<script>
window.__measure = (width) => {
  const menu = document.getElementById('menu')
  menu.style.width = width + 'px'
  const row = document.getElementById('row')
  const action = document.getElementById('action')
  const label = row.querySelector('.dsh-android-menuLabel')
  const r = row.getBoundingClientRect()
  const a = action.getBoundingClientRect()
  const l = label.getBoundingClientRect()
  return {
    rowWidth: Math.round(r.width),
    actionRight: Math.round(a.right),
    rowRight: Math.round(r.right),
    actionWidth: Math.round(a.width),
    labelRight: Math.round(l.right),
    overflow: Math.max(row.scrollWidth - row.clientWidth, menu.scrollWidth - menu.clientWidth),
    // The label must not run under the action.
    labelClears: Math.round(l.right) <= Math.round(a.left) + 1,
  }
}
</script></body></html>`

const pagePath = join(tmpdir(), `dsh-android-actions-${process.pid}.html`)
writeFileSync(pagePath, page)

const browser = await launchChrome()
if (browser === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the device-row geometry check')
  process.exit(failures === 0 ? 0 : 1)
}
try {
  await browser.navigate(pagePath)
  // 146px is what the selector measures at the narrowest sidebar width.
  for (const width of [146, 170, 240]) {
    const measured = JSON.parse(await browser.evaluate(`JSON.stringify(__measure(${width}))`))
    check(measured.overflow <= 1, `${width}px: the row and its action fit the menu (${measured.overflow}px overflow)`)
    check(measured.actionRight <= measured.rowRight + 1, `${width}px: the action stays inside the row (${measured.actionRight} ≤ ${measured.rowRight})`)
    check(measured.actionWidth >= 20, `${width}px: the action is wide enough to click (${measured.actionWidth}px)`)
    check(measured.labelClears, `${width}px: the label never runs under the action`)
  }
} finally {
  browser.close()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
