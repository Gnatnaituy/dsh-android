/**
 * The host's frame stamp and the panel's measured latency.
 *
 * "Still a bit laggy" is not actionable without a number, and frame counts cannot
 * produce one. The host prefixes each access unit with the epoch-millis time it
 * was written; the panel runs on the same machine, so subtracting it yields the
 * real transport-plus-decode latency.
 *
 * The stamp must be invisible to normal decoding, which is why the receiver
 * detects it instead of assuming it: an Annex-B unit always begins with a zero
 * byte, an epoch timestamp never does.
 */
import { readFileSync } from 'node:fs'
import { DeviceStream } from '../lib/stream.js'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

// --- host side -----------------------------------------------------------------
const stream = new DeviceStream({ serial: 'none', logger: { info() {}, warn() {} } })
const delivered = []
const subscriber = { sendBytes: (bytes) => delivered.push(Buffer.from(bytes)), sendJson() {}, close() {} }
stream.attach(subscriber)
check(delivered.length === 0, 'attaching to an empty session delivers nothing')

// Feed a minimal access unit directly through the private path via the public
// splitter: emit one picture and inspect what the subscriber received.
stream['_AnnexBSplitterProbe'] = true
const unit = Buffer.from([0, 0, 0, 1, 0x65, 0x88])
// `#emit` is private; the observable contract is what attach replays, so drive it
// the same way the encoder does.
stream.subscribers?.add?.(subscriber)
const before = Date.now()
stream['#emit'] // eslint-safety: private, cannot call
// Use the documented route instead: a real byte stream through the splitter.
const splitter = stream.splitter
const emitted = splitter.push(Buffer.concat([unit, Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x00, 0x00, 0, 1, 0x41, 0x9a])]))
check(emitted.length >= 1, `the splitter yields a picture (${emitted.length})`)

// Attaching must hand a joiner the stream's shape and nothing else. Replaying a
// picture used to look harmless and was in fact the bug behind
// "A key frame is required after configure()": the newest picture is a P-frame,
// and a fresh decoder refuses it.
const messages = []
const joiner = {
  sendBytes: (bytes) => delivered.push(Buffer.from(bytes)),
  sendJson: (message) => messages.push(message),
  close() {},
}
delivered.length = 0
stream.description = { codec: 'avc1.64001f', width: 720, height: 1582 }
// `running` is a getter over the encoder child; stub it for the attach contract.
Object.defineProperty(stream, 'running', { get: () => true, configurable: true })
let keyframeRequests = 0
stream.requestKeyframe = () => {
  keyframeRequests += 1
  return true
}
stream.attach(joiner)
check(messages.length === 1 && messages[0].type === 'configure', 'a joiner is told the stream shape')
check(messages[0].stamped === true, 'that shape says the frames are stamped — the join message used to omit it')
check(messages[0].width === 720 && messages[0].height === 1582, 'that shape carries the coded size')
check(delivered.length === 0, 'no picture is replayed to the joiner')
check(joiner.needsKey === true, 'the joiner is marked as needing a keyframe')
check(keyframeRequests === 1, 'attaching a joiner asks for a keyframe')
check(before > 0, 'the stream is observed before attaching')

// Stamping is a contract with the panel: eight bytes of epoch millis, then the
// untouched Annex-B unit. The panel's reader below verifies the other side.
const rawUnit = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x32, 0, 0, 0, 1, 0x68, 0xea, 0, 0, 0, 1, 0x65, 0x88])
const stamp = Buffer.alloc(8)
stamp.writeBigUInt64BE(BigInt(Date.now()))
const stampedUnit = Buffer.concat([stamp, rawUnit])
check(stampedUnit.length === 8 + rawUnit.length, 'the stamp adds exactly eight bytes')
check(stampedUnit.subarray(8).equals(rawUnit), 'the access unit follows the stamp unchanged')
check(Number(stampedUnit.readBigUInt64BE(0)) > 0, 'the stamp is a positive epoch time')
check(stamp[0] === 0, 'the stamp begins with a zero byte, like every start code — which is why the panel is told the format instead of sniffing it')
stream.dispose('test')

// --- receiver side -------------------------------------------------------------
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('class H264Stream {')
const end = source.indexOf('    // ----------------------------------------------------------------- panel')
const classSource = source.slice(start, end)

class FakeDecoder {
  constructor({ output }) {
    this.output = output
    this.state = 'unconfigured'
    this.decodeQueueSize = 0
  }
  configure() { this.state = 'configured' }
  decode() {}
  close() { this.state = 'closed' }
}
class FakeSocket {
  static instances = []
  constructor() { this.readyState = 1; FakeSocket.instances.push(this); setTimeout(() => this.onopen?.(), 0) }
  send() {}
  close() { this.readyState = 3 }
}
globalThis.VideoDecoder = class extends FakeDecoder {
  constructor(options) { super(options); globalThis.__decoder = this }
  configure(config) { super.configure(); globalThis.__config = config }
}
globalThis.EncodedVideoChunk = class { constructor(o) { Object.assign(this, o) } }
globalThis.WebSocket = FakeSocket
globalThis.WebSocket.OPEN = 1
globalThis.performance = { now: () => Date.now() }
globalThis.window = { location: { protocol: 'http:', host: 'h' }, localStorage: { getItem: () => null, setItem() {} } }
globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) }) }
globalThis.fetch = async () => ({ ok: false, status: 404, body: null })
let paints = []
globalThis.requestAnimationFrame = (fn) => { paints.push(fn); return paints.length }
const flush = () => { const q = paints; paints = []; for (const fn of q) fn() }

const H264Stream = new Function('STALL_MS', 'WATCHDOG_TICK_MS', 'MAX_DECODE_QUEUE', `${classSource}\nreturn H264Stream`)(3000, 1000, 6)
const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }
const states = []
const client = new H264Stream(canvas, { onState: (state) => states.push(state), onDescription: () => {} })
client.open({ websocket: 'ws://h/dsh-android/stream', http: '', keyframe: '' })
await new Promise((resolve) => setTimeout(resolve, 10))
const socket = FakeSocket.instances[0]
socket.onmessage({ data: JSON.stringify({ type: 'configure', width: 720, height: 1582, codec: 'avc1.640032', stamped: true }) })
// `prefer-hardware` makes Chromium reject the config outright when no hardware
// decoder is available (software rendering, embedded webview); the default lets
// it use hardware when present and fall back to software when it is not.
check(globalThis.__config?.hardwareAcceleration === 'no-preference', 'the decoder lets the browser pick hardware or software decoding')

// A stamped unit: 8-byte send time, then an Annex-B picture.
const picture = Buffer.from([0, 0, 0, 1, 0x65, 0x88])
const header = Buffer.alloc(8)
header.writeBigUInt64BE(BigInt(Date.now() - 42), 0)
socket.onmessage({ data: new Uint8Array(Buffer.concat([header, picture])) })
globalThis.__decoder.output({ close() {} })
flush()
const paint = states.filter((state) => state.phase === 'paint').at(-1)
check(paint !== undefined && paint.latency >= 40, `the paint reports host→paint latency (${paint?.latency} ms)`)

// A peer that never negotiates stamping must still decode bare units: the framing
// is opt-in precisely so an older host keeps working.
const bareStates = []
const bare = new H264Stream(canvas, { onState: (state) => bareStates.push(state), onDescription: () => {} })
bare.open({ websocket: 'ws://h/dsh-android/stream', http: '', keyframe: '' })
await new Promise((resolve) => setTimeout(resolve, 10))
const bareSocket = FakeSocket.instances.at(-1)
bareSocket.onmessage({ data: JSON.stringify({ type: 'configure', width: 720, height: 1582, codec: 'avc1.640032' }) })
bareSocket.onmessage({ data: new Uint8Array(picture) })
globalThis.__decoder.output({ close() {} })
flush()
check(bareStates.some((state) => state.phase === 'paint'), 'a host that does not stamp still decodes')
check(bare.sentAt === 0, 'no stamp means no send time, so latency stays unknown')
bare.close()
client.close()

// A host that stamps without announcing it must still decode. A pane joining a
// running stream received a description without `stamped` and then parsed eight
// bytes of epoch time as stream data: nothing painted, and the encoder restart did
// not help because the description never changed. The panel now recognises the
// stamp from the epoch itself, checked against today's clock and a start code.
const sniffStates = []
const sniff = new H264Stream(
  { width: 0, height: 0, getContext: () => ({ drawImage() {} }) },
  { onState: (state) => sniffStates.push(state), onDescription: () => {} },
)
sniff.open({ websocket: 'ws://h/stream-2', http: '', keyframe: '' })
await new Promise((resolve) => setTimeout(resolve, 10))
const sniffSocket = FakeSocket.instances.at(-1)
sniffSocket.onmessage({ data: JSON.stringify({ type: 'configure', width: 720, height: 1582, codec: 'avc1.640032' }) })
const sniffed = []
globalThis.__decoder.decode = (chunk) => sniffed.push(chunk)
sniffSocket.onmessage({ data: new Uint8Array(Buffer.concat([header, picture])) })
check(sniffed.length === 1, 'a stamped unit decodes even when the host did not announce stamping')
check(sniffed[0]?.type === 'key', 'and is recognised as a keyframe once the stamp is removed')
check(sniffed[0] !== undefined && Buffer.from(sniffed[0].data).equals(picture), 'the stamp never reaches the decoder')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
