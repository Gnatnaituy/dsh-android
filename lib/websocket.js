/**
 * A minimal WebSocket server for the H.264 stream.
 *
 * `webServer.registerUpgrade()` hands over a raw socket, and this plugin ships
 * no dependencies, so the RFC 6455 server side is implemented here: the
 * handshake, frame decoding for client control messages, and frame encoding for
 * outbound H.264 access units.
 *
 * Binary frames carry the stream itself — one access unit per frame, so a
 * `VideoDecoder` never sees a partial NAL unit — and text frames carry JSON
 * control messages (`configure`, `stats`, `error`). That split is deliberate:
 * the stream path stays byte-for-byte copies with no base64 or JSON overhead,
 * which matters when 116 fps is the point.
 *
 * Only what this plugin needs is implemented: no extensions, no subprotocols,
 * no fragmentation on send beyond what a large access unit requires, and no
 * masking on the server side (which the spec forbids anyway).
 * @module dsh-android/websocket
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

/** The magic GUID from RFC 6455 §1.3. */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** Opcodes that matter here. */
const OPCODE = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa }

/** Largest inbound control message accepted; the panel sends tiny JSON. */
const MAX_INBOUND = 1024 * 1024
/** Outbound frames are cut at this size; a keyframe can exceed 1 MB. */
const MAX_OUTBOUND = 1024 * 1024

/**
 * Compute the `Sec-WebSocket-Accept` value for a handshake.
 * @param {string} key - the client's `Sec-WebSocket-Key`.
 * @returns {string} the accept token.
 */
export function acceptKey(key) {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64')
}

/**
 * Encode one server-to-client frame.
 *
 * Frames over {@link MAX_OUTBOUND} are emitted as a first frame plus
 * continuation frames: a single enormous frame makes the browser buffer the
 * whole picture before delivering it, which would add a frame of latency at
 * exactly the moment (a keyframe) a client is waiting to paint.
 * @param {number} opcode - the frame opcode.
 * @param {Buffer} payload - the frame body.
 * @param {number[]} [out] - collector to push encoded frames into.
 * @returns {Buffer[]} encoded frames.
 */
export function encodeFrames(opcode, payload, out = []) {
  if (payload.length <= MAX_OUTBOUND) {
    out.push(encodeFrame(opcode, payload, true))
    return out
  }
  let offset = 0
  let first = true
  while (offset < payload.length) {
    const end = Math.min(offset + MAX_OUTBOUND, payload.length)
    out.push(encodeFrame(first ? opcode : OPCODE.CONTINUATION, payload.subarray(offset, end), end === payload.length))
    offset = end
    first = false
  }
  return out
}

/**
 * Encode one frame header plus payload.
 * @param {number} opcode - frame opcode.
 * @param {Buffer} payload - body.
 * @param {boolean} fin - the final-frame flag.
 * @returns {Buffer} the frame.
 */
function encodeFrame(opcode, payload, fin) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = (fin ? 0x80 : 0x00) | opcode
  return Buffer.concat([header, payload])
}

/**
 * One accepted WebSocket connection.
 */
export class WebSocketPeer extends EventEmitter {
  /**
   * @param {import('node:net').Socket | import('node:stream').Duplex} socket - the upgraded socket.
   * @param {Buffer} head - bytes that arrived with the upgrade request.
   */
  constructor(socket, head) {
    super()
    this.socket = socket
    this.buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
    this.closed = false
    this.fragmentOpcode = 0
    this.fragmentParts = []
    /** Bytes buffered across fragments, so a client cannot grow the heap. */
    this.fragmentBytes = 0
    /** Whether `close` has already been emitted; it must happen exactly once. */
    this.closeEmitted = false
    this.socket.on('data', (chunk) => this.#onData(chunk))
    this.socket.on('close', () => this.#onClose())
    this.socket.on('error', () => this.#onClose())
    // The panel pings; the kernel keeps a wedged socket from lingering forever.
    this.socket.setNoDelay?.(true)
  }

  /**
   * Complete the handshake on a fresh upgrade socket.
   * @param {import('node:http').IncomingMessage} req - the upgrade request.
   * @param {import('node:net').Socket} socket - the raw socket.
   * @param {Buffer} head - bytes after the request.
   * @param {string} [subprotocol] - optional protocol to echo.
   * @returns {WebSocketPeer|undefined} the peer, or undefined when the request was not a valid upgrade.
   */
  static accept(req, socket, head, subprotocol) {
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || key === '') {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return undefined
    }
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ]
    if (subprotocol !== undefined) lines.push(`Sec-WebSocket-Protocol: ${subprotocol}`)
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    return new WebSocketPeer(socket, head)
  }

  /**
   * @param {Buffer} chunk - incoming bytes.
   */
  #onData(chunk) {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.#readFrame()) {
      /* keep draining */
    }
  }

  /**
   * Decode one frame from the buffer, if a complete one is present.
   * @returns {boolean} whether a frame was consumed.
   */
  #readFrame() {
    const buffer = this.buffer
    if (buffer.length < 2) return false
    const fin = (buffer[0] & 0x80) !== 0
    const opcode = buffer[0] & 0x0f
    const masked = (buffer[1] & 0x80) !== 0
    let length = buffer[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < offset + 2) return false
      length = buffer.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buffer.length < offset + 8) return false
      const big = buffer.readBigUInt64BE(offset)
      if (big > BigInt(MAX_INBOUND)) {
        this.close(1009, 'message too big')
        return false
      }
      length = Number(big)
      offset += 8
    }
    if (length > MAX_INBOUND) {
      this.close(1009, 'message too big')
      return false
    }
    // A client frame must be masked (§5.1); an unmasked one is a protocol error.
    if (!masked) {
      this.close(1002, 'unmasked client frame')
      return false
    }
    if (buffer.length < offset + 4 + length) return false
    const mask = buffer.subarray(offset, offset + 4)
    offset += 4
    const payload = Buffer.allocUnsafe(length)
    for (let i = 0; i < length; i += 1) payload[i] = buffer[offset + i] ^ mask[i & 3]
    this.buffer = buffer.subarray(offset + length)

    this.#onFrame(fin, opcode, payload)
    return true
  }

  /**
   * Dispatch one decoded frame.
   * @param {boolean} fin - final frame of the message.
   * @param {number} opcode - frame opcode.
   * @param {Buffer} payload - body.
   */
  #onFrame(fin, opcode, payload) {
    if (opcode === OPCODE.CLOSE) {
      this.close(1000, '')
      return
    }
    if (opcode === OPCODE.PING) {
      this.#sendRaw(OPCODE.PONG, payload)
      return
    }
    if (opcode === OPCODE.PONG) return
    // Fragmented messages: accumulate until the final frame.
    if (opcode === OPCODE.CONTINUATION) {
      this.fragmentBytes += payload.length
      if (this.fragmentBytes > MAX_INBOUND) {
        // A fragmented message must be bounded as a whole, not per frame.
        this.close(1009, 'message too big')
        return
      }
      this.fragmentParts.push(payload)
      if (fin) {
        const whole = Buffer.concat(this.fragmentParts)
        const kind = this.fragmentOpcode
        this.fragmentParts = []
        this.fragmentBytes = 0
    /** Bytes buffered across fragments, so a client cannot grow the heap. */
    this.fragmentBytes = 0
    /** Whether `close` has already been emitted; it must happen exactly once. */
    this.closeEmitted = false
        this.fragmentOpcode = 0
        this.#deliver(kind, whole)
      }
      return
    }
    if (!fin) {
      this.fragmentOpcode = opcode
      this.fragmentParts = [payload]
      this.fragmentBytes = payload.length
      return
    }
    this.#deliver(opcode, payload)
  }

  /**
   * Emit a complete message.
   * @param {number} opcode - the message's opcode.
   * @param {Buffer} payload - the whole message.
   */
  #deliver(opcode, payload) {
    if (opcode === OPCODE.TEXT) {
      let message
      try {
        message = JSON.parse(payload.toString('utf8'))
      } catch {
        this.emit('message', { type: '', raw: payload.toString('utf8') })
        return
      }
      this.emit('message', message !== null && typeof message === 'object' ? message : { type: '' })
      return
    }
    if (opcode === OPCODE.BINARY) this.emit('buffer', payload)
  }

  /**
   * Queue bytes without throwing when the socket is already gone.
   * @param {number} opcode - frame opcode.
   * @param {Buffer} payload - body.
   */
  #sendRaw(opcode, payload) {
    if (this.closed || this.socket.writableLength > 32 * 1024 * 1024) {
      // A client that cannot drain 32 MB is not keeping up; dropping frames is
      // better than growing the host's heap without bound.
      if (this.socket.writableLength > 32 * 1024 * 1024) this.dropFrames += 1
      return
    }
    try {
      for (const frame of encodeFrames(opcode, payload)) this.socket.write(frame)
    } catch {
      this.#onClose()
    }
  }

  /**
   * Send one binary message — one H.264 access unit.
   * @param {Buffer} payload - the access unit.
   */
  sendBinary(payload) {
    this.#sendRaw(OPCODE.BINARY, payload)
  }

  /**
   * Send one JSON control message.
   * @param {object} value - the message.
   */
  sendJson(value) {
    this.#sendRaw(OPCODE.TEXT, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  /**
   * Whether the socket is still usable.
   * @returns {boolean} the state.
   */
  get alive() {
    return !this.closed && !this.socket.destroyed
  }

  /**
   * Start the closing handshake and drop the socket.
   * @param {number} [code] - close status.
   * @param {string} [reason] - close reason.
   */
  close(code = 1000, reason = '') {
    if (this.closed) return
    this.closed = true
    const reasonBytes = Buffer.from(reason, 'utf8')
    const payload = Buffer.allocUnsafe(2 + reasonBytes.length)
    payload.writeUInt16BE(code, 0)
    reasonBytes.copy(payload, 2)
    try {
      this.socket.write(encodeFrame(OPCODE.CLOSE, payload, true))
      this.socket.end()
    } catch {
      /* already gone */
    }
    if (this.closeEmitted !== true) {
      this.closeEmitted = true
      this.emit('close')
    }
  }

  /** Mark closed when the socket goes away underneath us. */
  #onClose() {
    if (this.closeEmitted === true) return
    this.closed = true
    this.closeEmitted = true
    this.emit('close')
  }
}

/** Field used by the backpressure guard; declared for clarity. */
WebSocketPeer.prototype.dropFrames = 0
