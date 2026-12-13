/**
 * Renders the panel's real stylesheet + real fit maths in headless Chrome and
 * measures the result. The CSS-only implementation this replaces left the canvas
 * at its raw size in every mode, which no amount of unit-testing the numbers
 * would have caught — the composition is what broke.
 */
import { execFileSync } from 'node:child_process'
import { launchChrome } from './chrome.mjs'

// Build the page from the real bundle first.
const page = execFileSync(process.execPath, [new URL('./fit-render-build.mjs', import.meta.url).pathname], { encoding: 'utf8' }).trim()
let failures = 0
const check = (c, m) => {
  if (!c) failures += 1
  console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`)
}
const browser = await launchChrome()
if (browser === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the render check')
  process.exit(0)
}
try {
  await browser.navigate(page)
  const evalIn = browser.evaluate
for (const [fit,frame] of [['contain','rounded'],['contain','device'],['contain','none'],['width','rounded'],['actual','rounded']]) {
  const d = await evalIn(`(()=>{ __apply(${JSON.stringify(fit)},${JSON.stringify(frame)})
    const c=document.getElementById('c'), s=document.getElementById('stage'), sh=document.getElementById('shell')
    const cr=c.getBoundingClientRect(), sr=s.getBoundingClientRect(), shr=sh.getBoundingClientRect()
    return {cw:cr.width,ch:cr.height,sw:sr.width-16,sh:sr.height-16,shellW:shr.width,shellH:shr.height} })()`)
  console.log(`  ${fit}/${frame}: canvas ${Math.round(d.cw)}×${Math.round(d.ch)} | stage ${Math.round(d.sw)}×${Math.round(d.sh)}`)
  check(Math.abs((d.cw/d.ch)-(720/1582))<0.02, `${fit}/${frame}: aspect preserved`)
  // The device bezel adds its 12px padding around the picture, so only the
  // undecorated frames must match the canvas exactly.
  const pad = frame === 'device' ? 24 : 0
  check(Math.abs(d.shellW-(d.cw+pad))<2 && Math.abs(d.shellH-(d.ch+pad))<2, `${fit}/${frame}: frame hugs the picture`)
  if(fit==='contain') check(d.cw<=d.sw+1 && d.ch<=d.sh+1, `${fit}/${frame}: fits the pane`)
  if(fit==='width') check(Math.abs(d.cw-d.sw)<=3, `${fit}/${frame}: fills the width`)
  if(fit==='actual') check(Math.abs(d.cw-720)<=1, `${fit}/${frame}: 1:1 pixels`)
}
} finally {
  browser.close()
}
console.log(failures===0?'PASS':`${failures} failure(s)`)
process.exit(failures===0?0:1)
