import { readFileSync, writeFileSync } from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const cssStart = src.indexOf('var STYLE_CSS = [')
const cssEnd = src.indexOf("].join('')", cssStart)
const css = new Function('return ' + src.slice(cssStart + 'var STYLE_CSS = '.length, cssEnd + 1) + '.join("")')()

// The same glyphs the toolbar uses, on the shared 16x16 grid.
const NAV = (children) => `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${children}</svg>`
const back = NAV('<path d="M9.5 3.5 5 8l4.5 4.5"/><path d="M5 8h6.5"/>')
const home = NAV('<path d="M2.6 7.2 8 2.9l5.4 4.3"/><path d="M4.2 6.6v6.1h7.6V6.6"/><path d="M6.7 12.7v-3h2.6v3"/>')
const recents = NAV('<rect x="2.5" y="2.5" width="8" height="8" rx="1.6"/><path d="M5.5 13.2h6.4a1.6 1.6 0 0 0 1.6-1.6V5.5"/>')
const shot = NAV('<path d="M2.5 5.4v-1.1a1.8 1.8 0 0 1 1.8-1.8h1.1"/><path d="M10.6 2.5h1.1a1.8 1.8 0 0 1 1.8 1.8v1.1"/><path d="M13.5 10.6v1.1a1.8 1.8 0 0 1-1.8 1.8h-1.1"/><path d="M5.4 13.5H4.3a1.8 1.8 0 0 1-1.8-1.8v-1.1"/><circle cx="8" cy="8" r="2.3"/>')
const feat = NAV('<path d="M2.6 5.2h10.8"/><path d="M2.6 10.8h10.8"/><circle cx="6" cy="5.2" r="1.9"/><circle cx="10.4" cy="10.8" r="1.9"/>')
const chev = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`

const bar = (width) => `<div class="dsh-android-pane" style="width:${width}px;height:200px">
  <div class="dsh-android-bar">
    <button class="dsh-android-device"><span class="dsh-android-dot" data-live="true"></span><span class="dsh-android-deviceName">PKB110</span>${chev.replace('width="11"','width="11"')}</button>
    <button class="dsh-android-btn" title="返回">${back}</button>
    <button class="dsh-android-btn" title="主屏">${home}</button>
    <button class="dsh-android-btn" title="最近任务">${recents}</button>
    <button class="dsh-android-btn" title="截图">${shot}</button>
    <button class="dsh-android-btn" title="功能与显示选项">${feat}</button>
    <div class="dsh-android-menu" id="deviceMenu" data-anchor="left" role="menu">
      <div class="dsh-android-menuItem" data-selected="true"><span class="dsh-android-check">✓</span><span class="dsh-android-menuLabel">PKB110</span><span class="dsh-android-menuHint">API 37</span></div>
      <div class="dsh-android-menuSep"></div>
      <div class="dsh-android-menuItem"><span class="dsh-android-check">✓</span><span class="dsh-android-menuLabel">重新扫描设备</span></div>
    </div>
    <div class="dsh-android-menu" id="featureMenu" data-anchor="right" role="menu" style="display:none">
      <div class="dsh-android-menuGroup">设备操作</div>
      <div class="dsh-android-menuItem"><span class="dsh-android-check">✓</span><span class="dsh-android-menuLabel">返回</span></div>
    </div>
  </div>
</div>`

const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#111}${css}</style>
<div id="host">${bar(360)}</div>
<script>
window.__render = (w) => { const pane = document.querySelector('.dsh-android-pane'); pane.style.width = w + 'px' }
window.__measure = () => {
  const bar = document.querySelector('.dsh-android-bar')
  const buttons = [...bar.querySelectorAll('.dsh-android-btn')].map(b => Math.round(b.getBoundingClientRect().width))
  const dev = bar.querySelector('.dsh-android-device').getBoundingClientRect()
  const barRect = bar.getBoundingClientRect()
  return { barW: barRect.width, scrollW: bar.scrollWidth, buttons,
    deviceW: Math.round(dev.width), total: Math.round(dev.width + buttons.reduce((a,b)=>a+b,0)),
    glyphSizes: [...bar.querySelectorAll('.dsh-android-btn > svg')].map(s => Math.round(s.getBoundingClientRect().width)),
    actionGlyphs: [...bar.querySelectorAll('.dsh-android-btn > svg')].slice(0,4).map(s => Math.round(s.getBoundingClientRect().width)),
    // Primary glyph of every button, including the feature mark (its chevron is
    // the last svg in that button and deliberately smaller).
    primaryGlyphs: [...bar.querySelectorAll('.dsh-android-btn')].map((b) => {
      const svg = b.querySelector('svg')
      const r = svg.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height) }
    }),
    deviceMenu: (() => { const r = document.getElementById('deviceMenu').getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) } })(),
    deviceBtn: (() => { const r = bar.querySelector('.dsh-android-device').getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right) } })(),
    featureBtn: (() => { const r = bar.querySelectorAll('.dsh-android-btn')[4].getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right) } })(),
    barRight: Math.round(bar.getBoundingClientRect().right) }
}
</script>`
writeFileSync(join(tmpdir(),'dsh-android-toolbar.html'), html)

/**
 * The toolbar's layout, measured in a real browser with the real stylesheet.
 *
 * The strip is ~340px wide and has to carry a device chooser plus five buttons.
 * Two things are easy to get wrong and invisible in a screenshot at one width:
 * the icon buttons drifting out of a uniform size (which is what made the home
 * glyph look thinner than its neighbours), and a menu anchoring to the wrong
 * edge — the device list used to open under the feature button.
 */
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
]
const CHROME = CHROME_CANDIDATES.find((candidate) => {
  try {
    execFileSync(candidate, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})
if (CHROME === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the toolbar check')
  process.exit(0)
}
const PORT=9337
const chrome=spawn(CHROME,['--headless=new',`--remote-debugging-port=${PORT}`,`--user-data-dir=${join(tmpdir(),'dsh-android-tb-profile')}`,'--no-first-run','--window-size=1200,900','about:blank'],{stdio:'ignore'})
const get=async(p)=>(await fetch(`http://127.0.0.1:${PORT}${p}`)).json()
for(let i=0;i<40;i++){ try{ await get('/json/version'); break }catch{ await new Promise(r=>setTimeout(r,250)) } }
const {webSocketDebuggerUrl}=(await get('/json/list'))[0]
const ws=new WebSocket(webSocketDebuggerUrl); let id=0; const pend=new Map()
const send=(m,p={})=>new Promise(r=>{const i=++id;pend.set(i,r);ws.send(JSON.stringify({id:i,method:m,params:p}))})
ws.onmessage=(e)=>{const m=JSON.parse(e.data); if(m.id&&pend.has(m.id)){pend.get(m.id)(m.result);pend.delete(m.id)}}
await new Promise(r=>ws.onopen=r)
await send('Page.enable'); await send('Runtime.enable')
await send('Page.navigate',{url:'file://'+join(tmpdir(),'dsh-android-toolbar.html')})
await new Promise(r=>setTimeout(r,700))
const ev=async(e)=>{const r=await send('Runtime.evaluate',{expression:e,returnByValue:true}); if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text); return r.result.value}
let failures=0
const check=(c,m)=>{ if(!c) failures++; console.log(`${c?'ok  ':'FAIL'} ${m}`) }
for (const w of [320,344,360,420]) {
  await ev(`__render(${w})`)
  const m = await ev('JSON.stringify(__measure())').then(JSON.parse)
  console.log(`  width ${w}: bar ${m.barW} scrollW ${m.scrollW} device ${m.deviceW} buttons [${m.buttons}] glyphs [${m.glyphSizes}]`)
  check(m.scrollW <= Math.ceil(m.barW)+1, `${w}px: the strip does not overflow`)
  check(m.deviceW >= 90, `${w}px: the device name keeps a readable width`)
  check(
    m.buttons.every((b) => Math.abs(b - m.buttons[0]) <= 1),
    `${w}px: every button in the strip is one width (${m.buttons.join(',')})`,
  )
  check(new Set(m.actionGlyphs).size === 1 && m.actionGlyphs[0] === 15, `${w}px: the four action glyphs share one size (${m.actionGlyphs.join(',')})`)
  check(
    m.primaryGlyphs.every((g) => g.w === 15 && g.h === 15),
    `${w}px: every button glyph, including the feature mark, is 15×15 (${m.primaryGlyphs.map((g) => `${g.w}x${g.h}`).join(',')})`,
  )
  // The device list must open under the device button, not under the feature button.
  check(Math.abs(m.deviceMenu.left - m.deviceBtn.left) <= 2, `${w}px: the device menu is left-aligned to its button (${m.deviceMenu.left} vs ${m.deviceBtn.left})`)
  check(m.deviceMenu.right <= m.barRight - 4, `${w}px: the device menu stays inside the pane`)
}
chrome.kill()
console.log(failures===0?'PASS':`${failures} failure(s)`)
process.exit(failures===0?0:1)
