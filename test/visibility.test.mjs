/**
 * A hidden pane must stop burning the phone and the browser.
 *
 * A pane that loses its tab, or a window that goes to the background, used to keep
 * the device encoder and the browser decoder running for nobody. The host can stop
 * the encoder without dropping the connection; the client asks it to, and resumes
 * with a keyframe when the pane comes back.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

// ------------------------------------------------------------- stream behaviour
const dir = mkdtempSync(join(tmpdir(), 'dsh-android-visibility-'))
const adbPath = join(dir, 'adb')
writeFileSync(adbPath, '#!/bin/sh\nexit 0\n')
chmodSync(adbPath, 0o755)
process.env.ADB = adbPath

const { DeviceStream } = await import('../lib/stream.js')
const messages = []
const logger = { info: (message) => messages.push(message), warn: (message) => messages.push(`WARN ${message}`) }
const stream = new DeviceStream({ serial: 'TESTVIS', logger })

check(stream.paused === false, 'a fresh stream is not paused')
stream.pauseStreaming()
check(stream.paused === true, 'pausing marks the stream paused, so fan-out stops')
check(stream.running === false, 'pausing releases the encoder')
check(messages.some((line) => line.includes('暂停')), 'pausing is logged for the panel log')
stream.pauseStreaming()
check(messages.filter((line) => line.includes('暂停')).length === 1, 'pausing twice is a no-op')
stream.resumeStreaming()
check(stream.paused === false, 'resuming clears the pause')
stream.dispose('test over')

// A stream torn down while paused must not come back paused.
const second = new DeviceStream({ serial: 'TESTVIS2', logger })
second.pauseStreaming()
second.dispose('test over')
check(second.paused === false, 'disposing a paused stream clears the flag')

// --------------------------------------------------------------- client wiring
const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
check(/IntersectionObserver/.test(client), 'the pane watches whether it is on screen')
check(
  /document\.addEventListener\('visibilitychange'/.test(client),
  'a backgrounded window counts as hidden too',
)
check(
  /invoke\('stream\.pause'/.test(client) && /invoke\('stream\.resume'/.test(client),
  'the client tells the host to pause and resume',
)
check(/stream\?\.pause\(\)/.test(client) && /stream\?\.resume\(\)/.test(client), 'the local decoder pauses and resumes as well')
check(/this\.paused === true\) return/.test(client), 'a paused decoder ignores units that are already in flight')
check(
  /matchMedia\('\(resolution: ' \+ \(window\.devicePixelRatio/.test(client),
  'a pixel-ratio change re-requests the encode width',
)
check(/pixelRatio: pixelRatio/.test(client), 'the width calculation uses the observed ratio')
check(/\[prefs\.quality, pictureWidthEstimate, nativeWidth, pixelRatio\]/.test(client), 'the ratio is a dependency of the encode width')

// ----------------------------------------------------------------- host wiring
const host = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
check(/handlers\.set\('stream\.pause'/.test(host) && /handlers\.set\('stream\.resume'/.test(host), 'the host exposes pause/resume over invoke')
check(/stream\.pauseStreaming\(\)/.test(host) && /stream\.resumeStreaming\(\)/.test(host), 'both carriers drive the same pause path')
check(
  /Promise\.allSettled\(lifts\)[\s\S]{0,200}stopInjectors\(\)/.test(host),
  'unload lifts the finger before it closes the input channels',
)
check(/streams\.get\(key\) !== twin/.test(host), 'twin retirement only disposes the session it inspected')

const channel = readFileSync(new URL('../lib/input-channel.js', import.meta.url), 'utf8')
check(/export async function cancelDrag/.test(channel), 'cancelDrag is awaitable, so unload can wait for it')
check(/dragEnd\(serial, size, undefined, undefined/.test(channel), 'the lift happens at the last known point, not the centre')

rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
