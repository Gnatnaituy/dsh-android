/**
 * How sharp the picture can be.
 *
 * A canvas bitmap looks sharp only while it is at least as large as the pixels it
 * is drawn into, so the encode width should follow the picture's on-screen width
 * times the display's pixel ratio — not the panel's CSS width. On a Retina display
 * a 344 CSS-px pane is 688 physical pixels, and a fixed 720-wide stream was being
 * stretched whenever the pane got wider than that.
 */
import { readFileSync } from 'node:fs'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('function streamWidthFor(input) {')
const end = source.indexOf('    /**', start)
check(start > 0 && end > start, 'streamWidthFor is present in the client bundle')
const streamWidthFor = new Function(`${source.slice(start, end)}; return streamWidthFor`)()

// A 2x display with a 344 CSS-px pane: the picture is 688 device pixels wide.
check(
  streamWidthFor({ quality: 'auto', pictureWidth: 344, pixelRatio: 2, nativeWidth: 1256 }) >= 688,
  'auto asks for at least the device pixels the pane occupies',
)
check(
  streamWidthFor({ quality: 'auto', pictureWidth: 344, pixelRatio: 2, nativeWidth: 1256 }) <= 1256,
  'auto never exceeds the device width',
)
// A narrow pane on a 1x display must not be encoded at phone resolution for nothing.
check(
  streamWidthFor({ quality: 'auto', pictureWidth: 300, pixelRatio: 1, nativeWidth: 1256 }) < 500,
  'auto stays small on a small 1x pane',
)
// The device's own resolution is the ceiling for every mode.
check(streamWidthFor({ quality: 'native', pictureWidth: 300, pixelRatio: 1, nativeWidth: 1256 }) === 1256, 'native uses the device width')
check(streamWidthFor({ quality: 'native', pictureWidth: 900, pixelRatio: 2, nativeWidth: 1080 }) === 1080, 'native is capped by the device')
check(streamWidthFor({ quality: '720', pictureWidth: 900, pixelRatio: 2, nativeWidth: 1256 }) === 720, 'a fixed choice is honoured')
check(streamWidthFor({ quality: '1080', pictureWidth: 100, pixelRatio: 1, nativeWidth: 1256 }) === 1080, '1080 is honoured')
// An unknown device width must not cap the fixed choices below their value.
check(streamWidthFor({ quality: '1080', pictureWidth: 100, pixelRatio: 1, nativeWidth: 0 }) === 1080, 'an unknown device width does not shrink a fixed choice')
// The encoder wants even dimensions on some hardware.
for (const pictureWidth of [301, 302, 333.7, 517]) {
  const width = streamWidthFor({ quality: 'auto', pictureWidth, pixelRatio: 1.5, nativeWidth: 1256 })
  check(width % 2 === 0, `width is even for picture ${pictureWidth} (${width})`)
}
// Degenerate inputs still produce a usable width.
check(streamWidthFor({ quality: 'auto', pictureWidth: 0, pixelRatio: 0, nativeWidth: 0 }) >= 360, 'no geometry still yields a legible width')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
