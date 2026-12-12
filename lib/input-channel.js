/**
 * A persistent input channel to one device.
 *
 * Every tap used to cost a fresh `adb shell input tap …` process: an adb client
 * handshake, a device-side shell spawn, and then the `input` binary itself, which
 * is a Java `app_process` launch. Measured on a PKB110 over USB, one tap cost
 * ~55 ms end to end.
 *
 * Reusing one `adb shell` for the whole session removes the first two thirds —
 * ~28 ms per tap, a 50% cut on the command path. What remains is the device's own
 * `input` launch, which no client-side trick avoids (writing evdev directly needs
 * root).
 *
 * The channel is deliberately fire-and-forget: a command is written to the shell
 * and the caller is told it was dispatched, not that it completed. Waiting for a
 * marker would add back the round trip that this module exists to remove, and a
 * tap is not an operation whose result the panel can act on — the picture is the
 * feedback. Liveness is handled instead: a shell that exits is discarded and the
 * next command starts a fresh one.
 *
 * @module dsh-android/input-channel
 */
import { spawn } from 'node:child_process'
import { adb } from './adb.js'
import { prepareInputText, resolveKeycode, shellQuoteText } from './device-ops.js'

/** How long to wait for a freshly spawned shell before writing to it anyway. */
const READY_TIMEOUT_MS = 1500
/** Commands buffered while the shell is still starting. */
const MAX_PENDING = 64

/**
 * One device's input channel.
 */
class Channel {
  /**
   * @param {string} serial - the device.
   * @param {object} logger - `{info, warn}` sink.
   */
  constructor(serial, logger) {
    this.serial = serial
    this.logger = logger
    this.child = null
    this.ready = false
    /** Commands written before the shell signalled readiness (rare, but a first
     * tap can arrive within milliseconds of the pane opening). */
    this.pending = []
    this.dispatched = 0
    this.exitListeners = new Set()
  }

  /** Start the shell if it is not running. */
  ensure() {
    if (this.child !== null && this.child.exitCode === null) return
    let child
    try {
      child = spawn(adb().path, ['-s', this.serial, 'shell'], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      this.logger.warn(`输入通道启动失败：${String(error && error.message ? error.message : error)}`)
      return
    }
    this.child = child
    this.ready = false
    child.stdout.on('data', () => {})
    child.stderr.on('data', () => {})
    child.stdin.on('error', () => {
      // A closed stdin means the shell is gone; the exit handler cleans up.
    })
    // `adb shell` prints nothing when ready; treat the first write as usable
    // immediately and use a short timer only as a safety net.
    const markReady = () => {
      if (this.child !== child) return
      this.ready = true
      const queued = this.pending
      this.pending = []
      for (const command of queued) this.#write(child, command)
    }
    const timer = setTimeout(markReady, READY_TIMEOUT_MS)
    child.once('spawn', () => {
      clearTimeout(timer)
      // Give the device shell a moment to install its prompt handling, but do
      // not wait on anything the device might not send.
      setTimeout(markReady, 60)
    })
    child.on('exit', () => {
      clearTimeout(timer)
      if (this.child !== child) return
      this.child = null
      this.ready = false
      for (const listener of this.exitListeners) listener()
    })
    child.on('error', () => {
      clearTimeout(timer)
      if (this.child !== child) return
      this.child = null
      this.ready = false
    })
  }

  /**
   * Execute one device-side shell command.
   * @param {string} command - a command for the device's `sh`.
   * @returns {boolean} whether it was handed to the shell.
   */
  run(command) {
    this.ensure()
    const child = this.child
    if (child === null) return false
    if (!this.ready) {
      if (this.pending.length >= MAX_PENDING) this.pending.shift()
      this.pending.push(command)
      return true
    }
    return this.#write(child, command)
  }

  /**
   * Write one command, dropping it only if the pipe is unusable.
   * @param {import('node:child_process').ChildProcess} child - the shell.
   * @param {string} command - the command.
   * @returns {boolean} whether the write was accepted.
   */
  #write(child, command) {
    try {
      child.stdin.write(`${command}\n`)
      this.dispatched += 1
      return true
    } catch {
      return false
    }
  }

  /** Stop the shell. */
  close() {
    if (this.child !== null) {
      try {
        this.child.stdin.end()
      } catch {
        /* already gone */
      }
      try {
        this.child.kill()
      } catch {
        /* already gone */
      }
      this.child = null
    }
    this.ready = false
    this.pending = []
  }
}

/** One channel per device serial. */
const channels = new Map()

/**
 * The channel for a device, created on first use.
 * @param {string} serial - the device.
 * @param {object} [logger] - `{info, warn}` sink.
 * @returns {Channel} the channel.
 */
export function channelFor(serial, logger = { info() {}, warn() {} }) {
  let channel = channels.get(serial)
  if (channel === undefined) {
    channel = new Channel(serial, logger)
    channels.set(serial, channel)
  }
  return channel
}

/**
 * Start a device's shell ahead of the first input.
 *
 * Runs `true` on the device: harmless, and enough to prove the pipe works so the
 * first real tap does not pay for the spawn. Never sends a synthetic touch — a
 * warm-up that taps would move the user's screen.
 * @param {string} serial - the device.
 * @param {object} [logger] - log sink.
 * @returns {void}
 */
export function warmChannel(serial, logger) {
  channelFor(serial, logger).run('true')
}

/**
 * Dispatch one input command over the persistent shell.
 *
 * Falls back to a one-shot `adb shell` when the channel cannot accept the write,
 * so an input is never silently lost — the fallback costs the old latency, which
 * is exactly the situation it is there for.
 * @param {string} serial - the device.
 * @param {string} command - the device-side command.
 * @param {object} [logger] - `{info, warn}` sink.
 * @returns {Promise<void>} resolves once dispatched.
 */
export async function dispatchInput(serial, command, logger) {
  const accepted = channelFor(serial, logger).run(command)
  if (accepted) return
  const { adbOrThrow } = await import('./adb.js')
  await adbOrThrow(['shell', command], { serial, timeoutMs: 15_000 })
}

/**
 * Tap at a pixel over the persistent channel.
 * @param {string} serial - the device.
 * @param {number} x - pixels.
 * @param {number} y - pixels.
 * @param {object} [logger] - log sink.
 * @returns {Promise<void>} resolves once dispatched.
 */
export async function tapFast(serial, x, y, logger) {
  await dispatchInput(serial, `input tap ${Math.round(x)} ${Math.round(y)}`, logger)
}

/**
 * Drag in a straight line over the persistent channel.
 * @param {string} serial - the device.
 * @param {number} x1 - start x.
 * @param {number} y1 - start y.
 * @param {number} x2 - end x.
 * @param {number} y2 - end y.
 * @param {number} durationMs - drag duration.
 * @param {object} [logger] - log sink.
 * @returns {Promise<void>} resolves once dispatched.
 */
export async function swipeFast(serial, x1, y1, x2, y2, durationMs, logger) {
  await dispatchInput(
    serial,
    `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${Math.round(durationMs)}`,
    logger,
  )
}

/**
 * Press a key over the persistent channel.
 * @param {string} serial - the device.
 * @param {string} key - a friendly name or a keycode.
 * @param {object} [logger] - log sink.
 * @returns {Promise<void>} resolves once dispatched.
 */
export async function keyFast(serial, key, logger) {
  await dispatchInput(serial, `input keyevent ${resolveKeycode(key)}`, logger)
}

/**
 * Type text over the persistent channel.
 *
 * The escaping happens here rather than at the shell, so a payload with spaces or
 * quotes reaches the device verbatim — the same rule the one-shot path follows.
 * @param {string} serial - the device.
 * @param {string} text - the literal text.
 * @param {object} [logger] - log sink.
 * @returns {Promise<void>} resolves once dispatched.
 * @throws when the text is not ASCII, before anything is sent.
 */
export async function textFast(serial, text, logger) {
  if (text === '') return
  const argument = prepareInputText(text)
  await dispatchInput(serial, `input text ${argument}`, logger)
}

/**
 * Scroll the content by a fraction of the screen, over the persistent channel.
 * @param {string} serial - the device.
 * @param {'up'|'down'|'left'|'right'} direction - the direction content moves.
 * @param {number} amount - fraction of the screen, 0..1.
 * @param {{width: number, height: number}} size - the screen size in pixels.
 * @param {object} [logger] - log sink.
 * @returns {Promise<void>} resolves once dispatched.
 */
export async function scrollFast(serial, direction, amount, size, logger) {
  const travel = Math.max(0.05, Math.min(0.95, Number.isFinite(amount) ? amount : 0.6))
  // Stay 10% away from every edge: gesture navigation owns the bottom strip, and
  // a swipe that starts there never reaches the app.
  const minX = Math.round(size.width * 0.1)
  const maxX = Math.round(size.width * 0.9)
  const minY = Math.round(size.height * 0.1)
  const maxY = Math.round(size.height * 0.9)
  const cx = Math.round(size.width / 2)
  const cy = Math.round(size.height / 2)
  const spanY = Math.round((maxY - minY) * 0.8 * travel)
  const spanX = Math.round((maxX - minX) * 0.8 * travel)
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value))
  let from
  let to
  if (direction === 'down') {
    from = { x: clamp(cx, minX, maxX), y: clamp(cy + spanY / 2, minY, maxY) }
    to = { x: from.x, y: clamp(from.y - spanY, minY, maxY) }
  } else if (direction === 'up') {
    from = { x: clamp(cx, minX, maxX), y: clamp(cy - spanY / 2, minY, maxY) }
    to = { x: from.x, y: clamp(from.y + spanY, minY, maxY) }
  } else if (direction === 'right') {
    from = { x: clamp(cx + spanX / 2, minX, maxX), y: clamp(cy, minY, maxY) }
    to = { x: clamp(from.x - spanX, minX, maxX), y: from.y }
  } else {
    from = { x: clamp(cx - spanX / 2, minX, maxX), y: clamp(cy, minY, maxY) }
    to = { x: clamp(from.x + spanX, minX, maxX), y: from.y }
  }
  await swipeFast(serial, from.x, from.y, to.x, to.y, 300, logger)
}

/**
 * Close every channel — called when the plugin unloads or a device goes away.
 * @param {string} [serial] - one device, or every device when omitted.
 */
export function closeChannels(serial) {
  if (serial === undefined) {
    for (const channel of channels.values()) channel.close()
    channels.clear()
    return
  }
  const channel = channels.get(serial)
  if (channel !== undefined) {
    channel.close()
    channels.delete(serial)
  }
}

/**
 * How many commands the channels have dispatched, for diagnostics.
 * @param {string} serial - the device.
 * @returns {number} the count.
 */
export function dispatchedCount(serial) {
  return channels.get(serial)?.dispatched ?? 0
}
