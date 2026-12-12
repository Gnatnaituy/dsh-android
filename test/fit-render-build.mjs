import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
// Extract the real CSS array the panel injects.
const cssStart = src.indexOf('var STYLE_CSS = [')
const cssEnd = src.indexOf("].join('')", cssStart)
const cssLiteral = src.slice(cssStart + 'var STYLE_CSS = '.length, cssEnd + 1)
const css = new Function('return ' + cssLiteral + '.join("")')()
// Extract the real fit function.
const fs0 = src.indexOf('function fitCanvasSize(input) {')
const fe0 = src.indexOf('    /** How long a connected stream may go completely silent', fs0)
const fitBody = src.slice(fs0, fe0)
const html = `<!doctype html><meta charset="utf-8">
<style>body{margin:0;background:#111}${css}</style>
<div class="dsh-android-pane" style="width:360px;height:640px">
  <div class="dsh-android-stage" id="stage" data-bg="panel">
    <div class="dsh-android-shell" id="shell" data-frame="rounded">
      <canvas class="dsh-android-canvas" id="c" data-fit="contain" width="720" height="1582"></canvas>
    </div>
  </div>
</div>
<script>
const fitCanvasSize = (() => { ${fitBody}; return fitCanvasSize })()
const stage = document.getElementById('stage')
const shell = document.getElementById('shell')
const c = document.getElementById('c')
const ctx = c.getContext('2d'); ctx.fillStyle = '#3dc'; ctx.fillRect(0,0,720,1582)
window.__apply = (fit, frame) => {
  c.dataset.fit = fit
  shell.dataset.frame = frame
  const sr = stage.getBoundingClientRect()
  // The panel measures the stage's CONTENT box (it has 8px padding a side).
  const box = fitCanvasSize({ videoWidth: c.width, videoHeight: c.height,
    stageWidth: sr.width - 16, stageHeight: sr.height - 16, fit, frame })
  if (!box) return
  shell.style.width = box.width + 'px'
  shell.style.height = box.height + 'px'
}
__apply('contain','rounded')
</script>`
const out = join(tmpdir(), 'dsh-android-fit.html')
writeFileSync(out, html)
console.log(out)
