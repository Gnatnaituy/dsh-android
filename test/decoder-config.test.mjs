/**
 * A software-only browser must be able to decode the phone's stream.
 *
 * The panel used to configure its decoder with `hardwareAcceleration:
 * 'prefer-hardware'`, assuming Chromium would fall back to software. It does not:
 * without a hardware H.264 decoder (disabled GPU, blocklisted driver, headless or
 * embedded webview) configure() fails asynchronously and the pane shows
 * "解码器错误：Unsupported configuration. Check isConfigSupported() prior to
 * calling configure()." This runs the shipped H264Stream against a real
 * VideoDecoder in a headless Chrome with no hardware decoder (`--disable-gpu`),
 * feeds one real keyframe captured from a device, and requires a painted frame.
 */
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AnnexBSplitter, describeAccessUnit } from '../lib/annexb.js'
import { launchChrome } from './chrome.mjs'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('class H264Stream {')
const end = source.indexOf('    // ----------------------------------------------------------------- panel')
check(start >= 0 && end > start, 'the shipped H264Stream class is extractable from the client bundle')

const capture = readFileSync(new URL('./fixtures/stream.h264', import.meta.url))
const splitter = new AnnexBSplitter()
const units = [...splitter.push(capture), ...splitter.flush()]
const description = describeAccessUnit(units[0])
check(description?.codec === 'avc1.640032', `the fixture is real H.264 (${description?.codec})`)
const keyframe = Buffer.from(units[0]).toString('base64')

const page = `<!doctype html><meta charset="utf-8"><title>decoder-config</title><script>
const fixture = Uint8Array.from(atob(${JSON.stringify(keyframe)}), (c) => c.charCodeAt(0));
const classSource = ${JSON.stringify(start >= 0 && end > start ? source.slice(start, end) : '')};
const H264Stream = new Function('STALL_MS', 'WATCHDOG_TICK_MS', 'MAX_DECODE_QUEUE', classSource + '\\nreturn H264Stream')(3000, 1000, 6);
class FakeSocket {
  static instances = [];
  constructor() { this.readyState = 1; FakeSocket.instances.push(this); }
  send() {}
  close() { this.readyState = 3; }
}
window.WebSocket = FakeSocket;
window.__run = async function () {
  const canvas = document.createElement('canvas');
  const states = [];
  const stream = new H264Stream(canvas, { onState: (state) => states.push(state), onDescription: () => {} });
  stream.open({ websocket: 'ws://probe/stream', http: '', keyframe: '' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const socket = FakeSocket.instances[0];
  if (!socket || !socket.onopen) return { error: 'no socket opened', phases: states.map((s) => s.phase) };
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'configure', ...${JSON.stringify(description)}, serial: 'probe', stamped: true }) });
  // Host-stamped wire format: 8-byte epoch millis, then the Annex-B access unit.
  const stamp = new DataView(new ArrayBuffer(8));
  stamp.setBigUint64(0, BigInt(Date.now()));
  const wire = new Uint8Array(8 + fixture.length);
  wire.set(new Uint8Array(stamp.buffer), 0);
  wire.set(fixture, 8);
  socket.onmessage({ data: wire.buffer });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && stream.painted === 0 && !states.some((s) => s.phase === 'error' || s.phase === 'closed')) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const result = {
    painted: stream.painted,
    errors: states.filter((s) => s.phase === 'error').map((s) => s.error),
    phases: states.map((s) => s.phase),
    canvas: [canvas.width, canvas.height],
    hardware: typeof VideoDecoder === 'function' ? (await VideoDecoder.isConfigSupported({ codec: ${JSON.stringify(description?.codec)}, codedWidth: ${description?.width ?? 0}, codedHeight: ${description?.height ?? 0}, hardwareAcceleration: 'prefer-hardware' })).supported : null,
  };
  stream.close();
  return result;
};
</script>`

const pagePath = join(tmpdir(), `dsh-android-decoder-config-${process.pid}.html`)
writeFileSync(pagePath, page)
const browser = await launchChrome()
if (browser === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the software-decoder check')
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  unlinkSync(pagePath)
  process.exit(failures === 0 ? 0 : 1)
}
try {
  await browser.navigate(pagePath)
  const evaluated = await browser.send('Runtime.evaluate', { expression: 'window.__run().then((value) => JSON.stringify(value))', awaitPromise: true, returnByValue: true })
  const result = JSON.parse(evaluated.result.value)
  check(result.hardware === false, 'the headless browser really has no hardware H.264 decoder (prefer-hardware is unsupported)')
  check(result.errors.length === 0, `configuring the stream decoder reports no error (${JSON.stringify(result.errors)})`)
  check(result.painted >= 1, `a real keyframe is decoded and painted (${result.painted} frame(s))`)
  check(result.canvas[0] === description?.width && result.canvas[1] === description?.height, `the canvas is sized from the SPS (${result.canvas?.join('x')})`)
} finally {
  browser.close()
  unlinkSync(pagePath)
}
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
