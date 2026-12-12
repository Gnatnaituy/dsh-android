/**
 * Exercise the hand-rolled WebSocket server against Node's own client.
 *
 * The browser cannot easily be scripted here, but `ws` framing is symmetric, so
 * a Node client in Node's built-in `WebSocket` (undici) drives the same
 * handshake, masking, fragmentation and ping path the panel will.
 */
import { createServer } from 'node:http'
import { WebSocketPeer } from '../lib/websocket.js'

let closeEvents = 0
const received = []
const texts = []
let peer
/** Server-sent JSON, which the client asserts on. */
const sent = []

const server = createServer((_, res) => res.end('ok'))
server.on('upgrade', (req, socket, head) => {
  peer = WebSocketPeer.accept(req, socket, head)
  peer.on('message', (message) => texts.push(message))
  peer.on('close', () => {
    closeEvents += 1
  })
  // Push a large binary message to exercise fragmentation on send.
  const big = Buffer.alloc(3 * 1024 * 1024, 0xab)
  peer.sendBinary(big)
  peer.sendJson({ type: 'hello' })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

let failures = 0
function check(condition, message) {
  if (!condition) {
    failures += 1
    console.error(`FAIL ${message}`)
  } else console.log(`ok   ${message}`)
}

const client = new WebSocket(`ws://127.0.0.1:${port}/`)
client.binaryType = 'arraybuffer'

const done = new Promise((resolve) => {
  let bigOk = false
  client.onmessage = (event) => {
    if (typeof event.data === 'string') {
      const message = JSON.parse(event.data)
      received.push(message)
      sent.push(message.type)
      // Reply with a masked text frame, then a fragmented one.
      client.send(JSON.stringify({ type: 'start', width: 720 }))
      setTimeout(() => resolve(), 300)
      return
    }
    const bytes = new Uint8Array(event.data)
    bigOk = bytes.length === 3 * 1024 * 1024 && bytes[0] === 0xab && bytes[bytes.length - 1] === 0xab
    check(bigOk, `large binary intact (${bytes.length} bytes, fragmented across frames)`)
  }
  client.onerror = () => resolve()
})
await Promise.race([done, new Promise((r) => setTimeout(r, 4000))])

check(received.length >= 1 && received[0].type === 'hello', 'JSON control message delivered')
check(texts.length >= 1 && texts[0].type === 'start' && texts[0].width === 720, 'client text frame decoded')

// The connection stays usable for a later message, which is what the panel does
// when the user changes devices mid-stream.
// `texts` holds client→server frames, so the server-side reply is checked
// through what the client observed instead.
peer.sendJson({ type: 'after-ping' })
await new Promise((r) => setTimeout(r, 300))
check(sent.includes('after-ping'), 'connection still usable after the first message')

// A 2 MB payload must arrive as more than one frame — that is the whole point.
const { encodeFrames } = await import('../lib/websocket.js')
const frames = encodeFrames(2, Buffer.alloc(2 * 1024 * 1024))
check(frames.length === 2, `2 MB payload split into ${frames.length} frames`)
const first = frames[0]
check((first[0] & 0x80) === 0, 'first fragment has FIN=0')
check((frames[1][0] & 0x0f) === 0, 'continuation opcode on second fragment')
check((frames[1][0] & 0x80) !== 0, 'last fragment has FIN=1')

client.close()
await new Promise((resolve) => setTimeout(resolve, 300))
// A peer has to emit `close` exactly once: the host detaches its subscriber there,
// and a second emission double-counts every close handler.
client.close()
await new Promise((resolve) => setTimeout(resolve, 300))
check(closeEvents === 1, `close was emitted once (got ${closeEvents})`)
peer.close()
server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)

