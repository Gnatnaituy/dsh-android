import { spawn, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
/**
 * Renders the panel's real stylesheet + real fit maths in headless Chrome and
 * measures the result. The CSS-only implementation this replaces left the canvas
 * at its raw size in every mode, which no amount of unit-testing the numbers
 * would have caught — the composition is what broke.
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
  console.log('SKIP: no Chrome/Chromium available for the render check')
  process.exit(0)
}
const PORT=9336
const chrome=spawn(CHROME,['--headless=new',`--remote-debugging-port=${PORT}`,`--user-data-dir=${join(tmpdir(), 'dsh-android-fit-profile')}`,'--no-first-run','--window-size=1200,900','about:blank'],{stdio:'ignore'})
const get=async(p)=>(await fetch(`http://127.0.0.1:${PORT}${p}`)).json()
for(let i=0;i<40;i++){ try{ await get('/json/version'); break }catch{ await new Promise(r=>setTimeout(r,250)) } }
const {webSocketDebuggerUrl}=(await get('/json/list'))[0]
const ws=new WebSocket(webSocketDebuggerUrl); let id=0; const pend=new Map()
const send=(m,p={})=>new Promise(r=>{const i=++id;pend.set(i,r);ws.send(JSON.stringify({id:i,method:m,params:p}))})
ws.onmessage=(e)=>{const m=JSON.parse(e.data); if(m.id&&pend.has(m.id)){pend.get(m.id)(m.result);pend.delete(m.id)}}
await new Promise(r=>ws.onopen=r)
await send('Page.enable'); await send('Runtime.enable')
// Build the page from the real bundle first.
const page = execFileSync(process.execPath, [new URL('./fit-render-build.mjs', import.meta.url).pathname], { encoding: 'utf8' }).trim()
await send('Page.navigate',{url:'file://' + page})
await new Promise(r=>setTimeout(r,800))
const evalIn = async (e) => { const r = await send('Runtime.evaluate',{expression:e,returnByValue:true}); if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text); return r.result.value }
let failures=0
const check=(c,m)=>{ if(!c) failures++; console.log(`${c?'ok  ':'FAIL'} ${m}`) }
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
chrome.kill(); console.log(failures===0?'PASS':`${failures} failure(s)`); process.exit(failures===0?0:1)
