/**
 * The display-fit maths.
 *
 * These cases are the numbers measured in a real browser for a 360×640 pane:
 * the earlier CSS-only implementation left the canvas at its raw 720×1582 in
 * every mode except "actual", so the expectations here are the sizes that were
 * verified to render correctly (see the headless-Chrome harness in the README).
 *
 * The function is pure and lives in the client bundle, which is served as a
 * plain script; it is loaded here by evaluating that bundle with a stub loader.
 */
import { readFileSync } from 'node:fs'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
/** Assert with a tolerance, because the result is rounded to whole pixels. */
function near(actual, expected, tolerance, message) {
  check(Math.abs(actual - expected) <= tolerance, `${message} (${actual} ≈ ${expected})`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// Pull the pure helper out of the factory by evaluating it in isolation.
const start = source.indexOf('function fitCanvasSize(input) {')
const end = source.indexOf('    /** How long a connected stream may go completely silent', start)
check(start > 0 && end > start, 'fitCanvasSize is present in the client bundle')
const body = source.slice(start, end)
const fitCanvasSize = new Function(`${body}; return fitCanvasSize`)()

const VIDEO = { videoWidth: 720, videoHeight: 1582 }
const STAGE = { stageWidth: 344, stageHeight: 624 }

// contain: the whole device is visible, so the limiting side is the height.
{
  const r = fitCanvasSize({ ...VIDEO, ...STAGE, fit: 'contain', frame: 'rounded' })
  near(r.height, 624, 2, 'contain: uses the available height')
  check(r.width <= 344, 'contain: stays inside the pane width')
  near(r.width / r.height, 720 / 1582, 0.02, 'contain: keeps the device aspect ratio')
}
// contain with the device bezel: the padding is subtracted from the space.
{
  const r = fitCanvasSize({ ...VIDEO, ...STAGE, fit: 'contain', frame: 'device' })
  check(r.height < 624 - 20, 'contain: the device bezel reduces the picture')
  check(r.height + 24 <= 624 + 1, 'contain: the bezel plus picture fits the pane')
}
// width: fills the width and overflows vertically (the stage scrolls).
{
  const r = fitCanvasSize({ ...VIDEO, ...STAGE, fit: 'width', frame: 'rounded' })
  check(r.width === 344, 'width: fills the pane width')
  check(r.height > 624, 'width: may exceed the pane height, so the stage scrolls')
  near(r.width / r.height, 720 / 1582, 0.02, 'width: keeps the device aspect ratio')
}
// actual: 1:1 pixels.
{
  const r = fitCanvasSize({ ...VIDEO, ...STAGE, fit: 'actual', frame: 'rounded' })
  check(r.width === 720 && r.height === 1582, 'actual: one CSS pixel per device pixel')
}
// A landscape device must be limited by width, not height.
{
  const r = fitCanvasSize({ videoWidth: 1582, videoHeight: 720, ...STAGE, fit: 'contain', frame: 'none' })
  check(r.width <= 344, 'contain: a landscape device fits the width')
  near(r.width / r.height, 1582 / 720, 0.02, 'contain: a landscape device keeps its ratio')
}
// Unknown sizes must not produce a degenerate box.
check(fitCanvasSize({ videoWidth: 0, videoHeight: 0, ...STAGE, fit: 'contain', frame: 'none' }) === undefined, 'no picture size → no box')
check(fitCanvasSize({ ...VIDEO, stageWidth: 0, stageHeight: 0, fit: 'contain', frame: 'none' }) === undefined, 'no stage size → no box')
// A tiny stage must still yield a usable box rather than a negative one.
{
  const r = fitCanvasSize({ videoWidth: 720, videoHeight: 1582, stageWidth: 10, stageHeight: 10, fit: 'contain', frame: 'device' })
  check(r.width >= 1 && r.height >= 1, 'a degenerate stage still yields a positive box')
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
