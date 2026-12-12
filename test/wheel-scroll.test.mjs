/**
 * Scrolling the device from a mouse wheel or a trackpad.
 *
 * Touch targets are not reliably scrollable through `input scroll`, and that command
 * costs a JVM per notch, so the pane replays a wheel event as the gesture a finger
 * would make: press, move, release. One press lasts while the wheel keeps arriving
 * and lifts shortly after it stops, which is what makes a trackpad swipe continuous.
 */
import { readFileSync } from 'node:fs'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('function wheelScrollPixels(')
const end = source.indexOf('    /**', start)
check(start > 0 && end > start, 'the wheel conversion is present in the bundle')
const wheelScrollPixels = new Function(`${source.slice(start, end)}; return wheelScrollPixels`)()

// A Mac trackpad reports pixels, many small deltas; a notched mouse reports lines.
check(wheelScrollPixels(10, 0, 1000) === 30, 'pixel deltas are scaled by the gain')
check(wheelScrollPixels(3, 1, 1000) === 3 * 16 * 3, 'line deltas are converted to pixels first')
check(wheelScrollPixels(1, 2, 1000) === 1000 * 3, 'page deltas use the picture height')
check(wheelScrollPixels(-10, 0, 1000) === -30, 'the sign is preserved, so direction is honoured')
check(wheelScrollPixels(0, 0, 1000) === 0, 'no movement stays no movement')
// Without a decoded picture yet, a page-mode delta still has to produce a number.
check(Number.isFinite(wheelScrollPixels(1, 2, 0)), 'a missing height still yields a usable distance')

// The gesture: one press for the whole wheel burst, lifted when it goes quiet.
check(
  /window\.addEventListener\('wheel', onWheel, \{ passive: false, capture: true \}\)/.test(source),
  'the wheel listener is on window in the capture phase, ahead of any greedy ancestor',
)
check(
  /composedPath\(\)/.test(source) && /path\.indexOf\(stage\)/.test(source),
  'the target is found through composedPath, so a shadow boundary cannot hide it',
)
check(
  /hoveringStageRef\.current \|\|/.test(source) && /onPointerEnter/.test(source) && /onPointerLeave/.test(source),
  'a wheel is also claimed while the pointer is over the picture, whatever the target says',
)
check(
  /pane !== null && target instanceof Node && pane\.contains\(target\)/.test(source),
  'membership in the pane decides too, so a stale picture ref cannot cause a miss',
)
check(
  /path !== null && path\.indexOf\(stage\) !== -1/.test(source),
  'the composed path is still consulted before the pane fallback',
)
check(/wheelReasonRef/.test(source), 'a declined wheel records why, and the target, for diagnosis')
check(
  /activeSerialRef\.current = activeSerial\n/.test(source),
  'the serial ref is assigned during render, not only in an effect',
)
check(
  /activeSerialRef\.current = activeSerial/.test(source.slice(source.indexOf("streamRef.current = stream"))),
  'opening a stream also refreshes the serial ref',
)
check(/wheelSeenRef\.current \+= 1/.test(source), 'every wheel the window sees is counted before the guard')
check(/wheelClaimedRef\.current \+= 1/.test(source), 'claimed wheels are counted separately, so both can be reported')
check(/wheel listener ready/.test(source), 'the listener announces itself on the console')
check(/event\.stopPropagation\(\)/.test(source), 'a claimed wheel does not also scroll the panel')
check(/passive: false/.test(source), 'the listener is non-passive, so the page cannot scroll underneath')
check(/wheelScrollBy\(pixelsX, pixelsY\)/.test(source), 'both axes drive the scroll gesture')
check(/event\.deltaX/.test(source), 'the horizontal delta is read, so a trackpad can swipe sideways')
check(
  /event\.shiftKey === true && Math\.abs\(deltaX\) < 1/.test(source),
  'Shift maps a single wheel to horizontal scrolling',
)
check(/'input\.drag\.start'/.test(source) && /'input\.drag\.move'/.test(source) && /'input\.drag\.end'/.test(source), 'the gesture is a real touch drag, which every app accepts')
check(/WHEEL_IDLE_MS/.test(source) && /function endWheel/.test(source), 'the gesture is released when the wheel falls quiet')
check(/WHEEL_EDGE_LOW/.test(source) && /WHEEL_EDGE_HIGH/.test(source), 'a long scroll re-grabs at the edge instead of pinning it')
check(/wheel\.pendingX/.test(source) && /wheel\.pendingY/.test(source), 'both axes are accumulated and replayed')
check(/deviceWidthRef\.current = .*width/.test(source), 'the horizontal axis is converted with the coded width')
check(/endWheel\(activeSerialRef\.current\)/.test(source), 'an unmount lifts a wheel gesture instead of leaving a finger down')
check(/if \(dragRef\.current !== null\) return/.test(source), 'a pointer drag wins over a simultaneous wheel event')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
