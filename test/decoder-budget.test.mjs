/**
 * What the two "frame" counters actually mean.
 *
 * A healthy stream reported "丢帧 177" against "共 1171 帧", which reads as damage
 * but was almost entirely the newest-frame-wins coalescing that keeps latency
 * low: decode runs ahead of the paint cadence, so surplus pictures are superseded
 * before they can be drawn. Losing those costs nothing visually.
 *
 * The other kind is real: an encoded unit discarded because the decoder fell
 * behind breaks the H.264 reference chain and smears the picture until the next
 * keyframe, so it must be counted separately and must request that keyframe.
 *
 * This drives the shipped H264Stream against a fake WebCodecs to pin both.
 */
import { readFileSync } from 'node:fs'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = source.indexOf('class H264Stream {')
const end = source.indexOf('    // ----------------------------------------------------------------- panel')
if (start < 0 || end < start) {
  console.error('cannot locate H264Stream in the client bundle')
  process.exit(2)
}
const classSource = source.slice(start, end)

/** One fake decoder whose queue depth the test controls. */
class FakeDecoder {
  constructor({ output, error }) {
    this.output = output
    this.error = error
    this.state = 'unconfigured'
    this.decodeQueueSize = 0
    this.closed = 0
  }
  configure() {
    this.state = 'configured'
  }
  decode(chunk) {
    if (this.state !== 'configured') throw new Error('decode before configure')
    this.decoded.push(chunk)
  }
  close() {
    this.state = 'closed'
    this.closed += 1
  }
}
FakeDecoder.prototype.decoded = []

/** A socket stand-in that records what the client sends. */
class FakeSocket {
  static instances = []
  constructor() {
    this.readyState = 1
    this.sent = []
    FakeSocket.instances.push(this)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
  }
}

globalThis.VideoDecoder = class extends FakeDecoder {
  constructor(options) {
    super(options)
    globalThis.__decoder = this
  }
}
globalThis.EncodedVideoChunk = class {
  constructor(options) {
    Object.assign(this, options)
  }
}
globalThis.WebSocket = FakeSocket
globalThis.WebSocket.OPEN = 1
globalThis.performance = { now: () => Date.now() }
globalThis.window = { location: { protocol: 'http:', host: 'host' }, localStorage: { getItem: () => null, setItem() {} } }
globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) }) }
globalThis.fetch = async () => ({ ok: false, status: 404, body: null })
globalThis.TextDecoder = TextDecoder

/** Paints are queued, not run, so coalescing can be observed. */
let paintQueue = []
globalThis.requestAnimationFrame = (fn) => {
  paintQueue.push(fn)
  return paintQueue.length
}
/** Run every queued paint once. */
function flushPaints() {
  const queue = paintQueue
  paintQueue = []
  for (const fn of queue) fn()
}

const H264Stream = new Function(
  'STALL_MS',
  'WATCHDOG_TICK_MS',
  'MAX_DECODE_QUEUE',
  `${classSource}\nreturn H264Stream`,
)(3000, 1000, 6)

const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }
const states = []
const stream = new H264Stream(canvas, { onState: (state) => states.push(state), onDescription: () => {} })
stream.open({ websocket: 'ws://host/dsh-android/stream', http: '', keyframe: '' })

// Wait for the fake socket to open, then configure the decoder.
await new Promise((resolve) => setTimeout(resolve, 10))
const socket = FakeSocket.instances[0]
const keyframeHead = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x32, 0, 0, 0, 1, 0x68, 0xea, 0, 0, 0, 1, 0x65, 0x88])
socket.onmessage({ data: JSON.stringify({ type: 'configure', width: 720, height: 1582, codec: 'avc1.640032' }) })

// --- Case 1: coalescing is not loss -------------------------------------------
const decoder = globalThis.__decoder
check(decoder !== undefined && decoder.state === 'configured', 'the decoder is configured from the host description')
// Five pictures decode before the paint runs; only the newest may be drawn.
for (let i = 0; i < 5; i += 1) decoder.output({ close() {} })
check(stream.coalesced === 4, `four superseded pictures are counted as coalesced (${stream.coalesced})`)
check(stream.dropped === 0, 'coalescing does not count as a drop')
flushPaints()
check(stream.painted === 1, `exactly one paint happened (${stream.painted})`)
check(stream.dropped === 0, 'no drop after painting')

// --- Case 2: a real drop resynchronises ---------------------------------------
socket.sent.length = 0
decoder.decodeQueueSize = 10
decoder.decoded.length = 0
socket.onmessage({ data: keyframeHead.buffer })
check(stream.dropped === 1, `a backlogged unit counts as dropped (${stream.dropped})`)
check(decoder.decoded.length === 0, 'the dropped unit was never decoded')
check(
  socket.sent.some((message) => String(message).includes('keyframe')),
  'a keyframe is requested after a drop, so the reference chain resyncs',
)
check(stream.resyncs === 1, `the resync is counted (${stream.resyncs})`)
check(stream.coalesced === 4, 'the drop did not inflate the coalescing counter')

// --- Case 3: recovering from the backlog decodes again ------------------------
decoder.decodeQueueSize = 0
socket.onmessage({ data: keyframeHead.buffer })
check(decoder.decoded.length === 1, 'a unit is decoded once the backlog clears')
check(decoder.decoded[0].type === 'key', 'the SPS/IDR unit is typed as a key frame')

stream.close()
const last = states.filter((state) => state.phase === 'paint').at(-1)
check(last !== undefined && 'coalesced' in last && 'dropped' in last, 'the paint state carries both counters')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
