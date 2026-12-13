/**
 * The details popover: what it says, and that it fits.
 *
 * The pane answers "is this stream healthy" with the HUD. The details button answers
 * the earlier question — which device is this, what is it encoding, and over what
 * transport — so the values have to be complete and the popover has to fit a ~340px
 * sidebar without overflowing it.
 *
 * The geometry is measured in Chrome with the real stylesheet; the wiring (which
 * button toggles it, which host call resolves the native resolution) is pinned
 * against the client source, the same way the other pane tests work, because the
 * client is served as a single factory rather than an importable module.
 */
import { execFileSync } from 'node:child_process'
import { launchChrome } from './chrome.mjs'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// ------------------------------------------------------------------- wiring
check(
  /title: '当前设备详情'/.test(source) && /setMenu\(menu === 'details' \? '' : 'details'\)/.test(source),
  'a toolbar button toggles the details popover',
)
check(/'data-on': menu === 'details'/.test(source), 'the button shows its own pressed state')
check(/function detailsMenu\(\)/.test(source) && /className: 'dsh-android-menu dsh-android-details'/.test(source), 'the popover is a menu anchored like the others')
check(/'data-anchor': 'right'/.test(source), 'the popover opens toward the pane edge')
check(
  /invoke\('screen\.size', \{ serial: activeSerial \}\)/.test(source),
  'opening it fetches the device resolution that the rest of the pane never needs',
)
check(
  /closest\('\.dsh-android-menu, \.dsh-android-bar'\)/.test(source),
  'an outside click closes it through the shared popover handling',
)
check(
  /function DetailsGlyph\(props\)/.test(source) && /h\(DetailsGlyph, \{ size: 15 \}\)/.test(source),
  'the button is an icon in the same 15px frame as the other actions',
)

// Every fact the popover claims to show has to be there.
for (const label of [
  '名称',
  '序列号',
  '连接',
  '系统',
  '原生分辨率',
  '编码分辨率',
  '面板显示',
  '编码格式',
  '状态',
  '传输',
  '帧率',
  '延迟',
  '上屏',
  '合并',
  '丢弃',
  '触摸',
  '息屏',
]) {
  check(new RegExp(`detailRow\\(\\s*'[a-z]+',\\s*'${label}'`).test(source), `the popover shows ${label}`)
}
check(/phaseLabels/.test(source) && /stalled: '卡顿（已请求关键帧）'/.test(source), 'an unhealthy phase is named in words, not shown raw')
check(/painted\.latency >= 0 \? Math\.round\(painted\.latency\)/.test(source), 'the latency is rounded for reading')
// Typography follows the feature menu: a 12px primary label and a 10px caption
// value, so the popover reads as the same kind of list rather than a second menu.
check(
  /\.dsh-android-detailKey\{[^}]*font-size:12px/.test(source) && /\.dsh-android-detailValue\{[^}]*font-size:10px/.test(source),
  'the details rows use the settings menu type sizes',
)
check(/\.dsh-android-detailRow\{[^}]*padding:5px 7px/.test(source), 'the details rows use the settings menu padding')

// Opening the popover before the first SPS used to throw: `fitted` is undefined
// until the picture has a size, and reading `fitted.width` through it unmounted the
// whole pane. Every optional size in the popover is guarded now.
check(
  /fitted !== undefined && fitted !== null && fitted\.width > 0/.test(source),
  'the drawn size is guarded before it is read',
)
check(/nativeSize !== null && nativeSize !== undefined && nativeSize\.width > 0/.test(source), 'the native size is guarded before it is read')

// And a render error in the pane can no longer blank the sidebar: a boundary
// reports it with a retry instead of letting React unmount the tree.
check(/class PaneBoundary extends React\.Component/.test(source), 'the pane is wrapped in an error boundary')
check(/getDerivedStateFromError/.test(source) && /'面板渲染出错'/.test(source), 'the boundary shows the failure instead of an empty panel')
check(
  /\(props\) => h\(PaneBoundary, null, h\(DevicePanel, props\)\)/.test(source),
  'the slot registers the boundary around the panel',
)
check(/onClick: \(\) => this\.setState\(\{ error: '' \}\)/.test(source), 'the boundary offers a retry')

// ----------------------------------------------------------------- geometry
const start = source.indexOf('var STYLE_CSS = [')
const end = source.indexOf("].join('')", start)
check(start > 0 && end > start, 'the stylesheet is extractable')
const css = new Function(`return ${source.slice(start + 'var STYLE_CSS = '.length, end + 1)}`)().join('')

const rows = [
  ['设备', ''],
  ['名称', 'PKB110'],
  ['序列号', '192.168.31.253:5555'],
  ['连接', 'Wi-Fi'],
  ['系统', 'Android 17（API 37）'],
  ['画面', ''],
  ['原生分辨率', '1256×2760'],
  ['编码分辨率', '720×1584'],
  ['面板显示', '344×757'],
  ['编码格式', 'avc1.640032'],
  ['串流', ''],
  ['状态', '运行中'],
  ['传输', 'WebSocket'],
]
const rowHtml = rows
  .map(([key, value]) =>
    value === ''
      ? `<div class="dsh-android-menuGroup">${key}</div>`
      : `<div class="dsh-android-detailRow"><span class="dsh-android-detailKey">${key}</span><span class="dsh-android-detailValue">${value}</span></div>`,
  )
  .join('')

const page = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-label-primary:#111;--dsw-alias-label-caption:#777;
        --dsw-alias-border-l1:#e6e6e6;--dsw-alias-border-l3:#d0d0d0;--dsw-font-family:system-ui}
  body{margin:0;background:#fff;padding:12px}
${css}
</style></head><body>
<div class="dsh-android-pane" id="pane" style="width:344px">
  <div class="dsh-android-bar">
    <button class="dsh-android-device"><span class="dsh-android-deviceName">PKB110</span></button>
    <button class="dsh-android-btn">↩</button>
    <button class="dsh-android-btn">⌂</button>
    <button class="dsh-android-btn">▢</button>
    <button class="dsh-android-btn">◉</button>
    <button class="dsh-android-btn" title="当前设备详情">详情</button>
    <button class="dsh-android-btn">≡</button>
  </div>
  <div class="dsh-android-menu dsh-android-details" id="details" data-anchor="right" role="dialog" style="display:none">
    ${rowHtml}
  </div>
</div>
<script>
window.__open = () => { document.getElementById('details').style.display = 'block' }
window.__close = () => { document.getElementById('details').style.display = 'none' }
window.__measure = (width) => {
  const pane = document.getElementById('pane')
  pane.style.width = width + 'px'
  const details = document.getElementById('details')
  const p = pane.getBoundingClientRect()
  const d = details.getBoundingClientRect()
  const values = [...details.querySelectorAll('.dsh-android-detailValue')].map((v) => Math.round(v.getBoundingClientRect().right))
  const keys = [...details.querySelectorAll('.dsh-android-detailKey')].map((v) => Math.round(v.getBoundingClientRect().left))
  return {
    pane: { left: Math.round(p.left), right: Math.round(p.right), width: Math.round(p.width) },
    popover: { left: Math.round(d.left), right: Math.round(d.right), width: Math.round(d.width) },
    overflow: details.scrollWidth - details.clientWidth,
    valueRights: values,
    keyLefts: keys,
    visible: details.style.display !== 'none',
  }
}
</script></body></html>`

const pagePath = join(tmpdir(), `dsh-android-details-${process.pid}.html`)
execFileSync('sh', ['-c', `cat > ${JSON.stringify(pagePath)} <<'HTML'\n${page}\nHTML`])

const browser = await launchChrome()
if (browser === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the details geometry check')
  process.exit(failures === 0 ? 0 : 1)
}
try {
  await browser.navigate(pagePath)
  check((await browser.evaluate('JSON.stringify(__measure(344))').then(JSON.parse)).visible === false, 'the popover starts hidden')
  await browser.evaluate('__open()')
  for (const width of [320, 344, 360, 420]) {
    const measured = JSON.parse(await browser.evaluate(`JSON.stringify(__measure(${width}))`))
    check(measured.popover.left >= measured.pane.left, `${width}px: the popover stays inside the pane on the left`)
    check(measured.popover.right <= measured.pane.right + 1, `${width}px: the popover stays inside the pane on the right`)
    check(measured.popover.width <= measured.pane.width, `${width}px: the popover is no wider than the pane (${measured.popover.width}/${measured.pane.width})`)
    check(measured.overflow <= 1, `${width}px: no row overflows horizontally (${measured.overflow}px)`)
    // Every value is right-aligned to the same edge, which is what keeps the list
    // readable when one row says "1" and the next says "1256×2760".
    check(new Set(measured.valueRights).size === 1, `${width}px: all values share one right edge (${[...new Set(measured.valueRights)].join(',')})`)
    check(new Set(measured.keyLefts).size === 1, `${width}px: all keys share one left edge`)
  }
  await browser.evaluate('__close()')
  check((await browser.evaluate('JSON.stringify(__measure(344))').then(JSON.parse)).visible === false, 'closing hides it again')
} finally {
  browser.close()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
