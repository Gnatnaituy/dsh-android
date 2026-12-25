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
  /className: 'dsh-android-detached'/.test(source) &&
    /className: 'dsh-android-reconnect'/.test(source) &&
    /className: 'dsh-android-reconnectIcon'/.test(source) &&
    /'重新连接'/.test(source),
  'the detached overlay uses a dedicated glass panel and a labelled reconnect button with an icon',
)
check(
  /\.dsh-android-reconnect:hover\{/.test(source) &&
    /\.dsh-android-reconnect:active\{/.test(source) &&
    /\.dsh-android-reconnect:focus-visible\{/.test(source),
  'the reconnect button has hover, pressed and keyboard-focus states',
)
const reconnectRules = (source.match(/'\.dsh-android-reconnect[^']*'/g) ?? []).join('\n')
check(
  /box-shadow:none/.test(reconnectRules) &&
    !/filter:|transform:|gradient|brightness|scale\(/.test(reconnectRules) &&
    /:hover\{opacity:\.88\}/.test(reconnectRules),
  'the reconnect button is flat: solid colour, no shadow, gradient, glow or press transform',
)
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
<div id="screen" style="position:relative;width:320px;height:480px;margin-top:16px;background:#000">
  <div class="dsh-android-overlay">
    <div class="dsh-android-detached" id="detached">
      <div class="dsh-android-overlayTitle">已手动断开</div>
      <div class="dsh-android-detachedSerial">192.168.12.20:46513</div>
      <button type="button" class="dsh-android-reconnect" id="reconnect">
        <svg class="dsh-android-reconnectIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20 12a8 8 0 1 1-2.34-5.66"></path>
          <path d="M20 4v5h-5"></path>
        </svg>
        重新连接
      </button>
    </div>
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
window.__measureReconnect = (width) => {
  const screen = document.getElementById('screen')
  screen.style.width = width + 'px'
  const card = document.getElementById('detached')
  const button = document.getElementById('reconnect')
  const r = screen.getBoundingClientRect()
  const c = card.getBoundingClientRect()
  const b = button.getBoundingClientRect()
  const style = getComputedStyle(button)
  return {
    screenLeft: Math.round(r.left),
    screenRight: Math.round(r.right),
    screenTop: Math.round(r.top),
    screenBottom: Math.round(r.bottom),
    cardLeft: Math.round(c.left),
    cardRight: Math.round(c.right),
    cardTop: Math.round(c.top),
    cardBottom: Math.round(c.bottom),
    buttonLeft: Math.round(b.left),
    buttonRight: Math.round(b.right),
    buttonWidth: Math.round(b.width),
    buttonHeight: Math.round(b.height),
    buttonCenterX: Math.round(b.left + b.width / 2),
    screenCenterX: Math.round(r.left + r.width / 2),
    backgroundColor: style.backgroundColor,
    color: style.color,
    borderRadius: parseFloat(style.borderRadius),
    fontSize: parseFloat(style.fontSize),
    fontWeight: Number(style.fontWeight),
    pointerEvents: style.pointerEvents,
    boxShadow: style.boxShadow,
    backgroundImage: style.backgroundImage,
    transform: style.transform,
    filter: style.filter,
    overflowX: Math.max(screen.scrollWidth - screen.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth),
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
  // The reconnect button in the manual-disconnect overlay: larger than the 24px
  // toolbar control, primary-coloured, touch-sized and still inside a narrow pane.
  for (const width of [240, 320, 420]) {
    const measured = JSON.parse(await browser.evaluate(`JSON.stringify(__measureReconnect(${width}))`))
    check(measured.buttonHeight >= 44, `${width}px: the reconnect button is touch-sized (${measured.buttonHeight}px high)`)
    check(measured.buttonWidth >= 132, `${width}px: the reconnect button is generous, not a tiny outline (${measured.buttonWidth}px wide)`)
    check(
      measured.cardLeft >= measured.screenLeft &&
        measured.cardRight <= measured.screenRight &&
        measured.cardTop >= measured.screenTop &&
        measured.cardBottom <= measured.screenBottom,
      `${width}px: the detached card fits inside the picture area`,
    )
    check(
      measured.buttonLeft >= measured.cardLeft && measured.buttonRight <= measured.cardRight,
      `${width}px: the reconnect button stays inside its card (${measured.buttonLeft}–${measured.buttonRight} in ${measured.cardLeft}–${measured.cardRight})`,
    )
    check(Math.abs(measured.buttonCenterX - measured.screenCenterX) <= 1, `${width}px: the reconnect button stays centred`)
    check(
      measured.backgroundColor === 'rgb(37, 99, 235)' && measured.color === 'rgb(255, 255, 255)',
      `${width}px: the reconnect button is a filled primary call-to-action (${measured.backgroundColor}, ${measured.color})`,
    )
    check(
      measured.borderRadius >= 10 && measured.fontSize >= 14 && measured.fontWeight >= 600 && measured.pointerEvents === 'auto',
      `${width}px: the reconnect button has rounded corners, a strong label and receives clicks`,
    )
    check(
      measured.boxShadow === 'none' &&
        measured.backgroundImage === 'none' &&
        measured.transform === 'none' &&
        measured.filter === 'none',
      `${width}px: the reconnect button renders flat (no shadow, gradient, filter or transform)`,
    )
    check(measured.overflowX <= 1, `${width}px: the detached overlay causes no horizontal overflow (${measured.overflowX}px)`)
  }
} finally {
  browser.close()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
