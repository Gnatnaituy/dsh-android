/**
 * One live H.264 stream from one device.
 *
 * This is the module 方案A is named for. The old shape — a `screencap -p` loop
 * serving PNG frames over multipart — costs a full PNG encode on the device and
 * a full PNG decode in the browser for every frame, and measures ~4 fps at
 * ~600 KB/s on a 1256×2760 phone. Here the device's own hardware H.264 encoder
 * produces the stream once, and the browser decodes it with WebCodecs:
 *
 *     adb exec-out screenrecord --output-format=h264 -   (Annex-B on stdout)
 *              │
 *              ├─ AnnexBSplitter  → one access unit per picture
 *              ├─ SPS parse       → codec string / coded size for VideoDecoder
 *              └─ WebSocket       → the access unit, unchanged
 *
 * Nothing is transcoded, re-muxed or re-encoded anywhere in the path, which is
 * what makes the latency difference real rather than cosmetic: the bytes on the
 * wire are the encoder's own output, and the browser's decoder consumes them
 * exactly as a media element would.
 *
 * A session outlives any one viewer. The panel may unmount (a session switch, a
 * collapsed column) and the agent may ask for a stream while the panel is
 * closed, so subscribers attach and detach freely while the encoder keeps
 * running; the session itself is torn down only when nothing has wanted it for
 * {@link IDLE_GRACE_MS}.
 *
 * @module dsh-android/stream
 */
import { spawn } from 'node:child_process'
import { adb, runAdb } from './adb.js'
import { AnnexBSplitter, describeAccessUnit, isKeyframeUnit } from './annexb.js'
import { displaySize } from './devices.js'

/**
 * Prefix a unit with the host's send time.
 *
 * The panel runs on the same machine as this process, so its `Date.now()` is the
 * same clock: subtracting the stamp gives the real transport-plus-decode latency,
 * which is the only honest way to tell whether a change actually helped. The
 * prefix is 8 bytes on a picture that is tens of kilobytes. The `configure` control
 * message announces it, because the bytes themselves are ambiguous: an epoch
 * timestamp's high bytes are zero, exactly like an Annex-B start code.
 * @param {Buffer} unit - the raw access unit.
 * @returns {Buffer} the stamped unit.
 */
function stampUnit(unit) {
  const stamped = Buffer.allocUnsafe(8 + unit.length)
  stamped.writeBigUInt64BE(BigInt(Date.now()), 0)
  unit.copy(stamped, 8)
  return stamped
}

/**
 * Where this process records the pid of its encoder on a device.
 *
 * Killing the local `adb` client does not reliably end the `screenrecord` running
 * on the device, so the pid is recorded and later killed explicitly — after
 * checking its command line, so a recycled pid is never touched.
 *
 * The name carries the host process id on purpose. Two host processes can drive
 * the same device at once (a running DSH and a test, or two profiles), and a
 * per-device name made them share one file: each would read the other's pid, kill
 * its encoder, and both would restart in a loop roughly twice a second.
 * @param {string} serial - the device.
 * @returns {string} the device-side pid file path.
 */
function encoderPidFile(serial) {
  const safe = serial.replace(/[^a-zA-Z0-9]/g, '_')
  return `/data/local/tmp/dsh-screenrecord-${safe}-${process.pid}.pid`
}

/** How long a session with no subscribers is kept before the encoder is stopped. */
export const IDLE_GRACE_MS = 90_000
/** Restart backoff after the encoder exits on its own (a rotation does this). */
const RESTART_DELAY_MS = 250
/** Ceiling for one restart burst before the session reports failure. */
const MAX_CONSECUTIVE_RESTARTS = 12

/**
 * A frame that arrives faster than this is handed straight to the decoder, but
 * the *keyframe* request rate is capped so a reconnecting client cannot spin the
 * encoder.
 */
const KEYFRAME_INTERVAL_MS = 1000

/**
 * One WebSocket client of a stream.
 * @typedef {object} StreamSubscriber
 * @property {(data: Buffer) => void} sendBytes - write H.264 bytes to the client.
 * @property {(payload: object) => void} sendJson - write a control message.
 * @property {() => void} close - drop the client.
 */

/**
 * One live stream from one device.
 */
export class DeviceStream {
  /**
   * @param {object} options - session options.
   * @param {string} options.serial - the device to stream.
   * @param {object} [options.logger] - `{info, warn}` sink.
   */
  constructor(options) {
    this.serial = options.serial
    this.logger = options.logger ?? { info() {}, warn() {} }
    /** @type {Set<StreamSubscriber>} */
    this.subscribers = new Set()
    /** @type {import('node:child_process').ChildProcess|null} */
    this.child = null
    this.splitter = new AnnexBSplitter()
    /** Decoder description, filled in when the first SPS is seen. */
    this.description = undefined
    this.lastConfigureSig = ''
    /** @type {Buffer|null} the newest access unit, for a late joiner. */
    for (const subscriber of this.subscribers) subscriber.needsKey = true
    this.startedAt = 0
    this.paused = false
    /** An in-flight device-side encoder release, awaited by the next start. */
    this.releasing = null
    /** Stale encoders are swept once per session, before the first start. */
    this.swept = false
    /** The pane wakes a dozing device once per session, on the first attach. */
    this.wokeOnce = false
    this.stopped = false
    this.stoppedReason = ''
    this.disposed = false
    this.starting = false
    this.bytesOut = 0
    this.unitsOut = 0
    this.restarts = 0
    this.lastKeyframeRequest = 0
    this.idleTimer = null
    this.restartTimer = null
    this.lastError = ''
    /** Diagnostics the panel shows so a stall is explainable, not mysterious. */
    this.stats = { startedAt: 0, bytes: 0, units: 0, fps: 0, bitrate: 0, lastUnitAt: 0 }
    this.fpsWindow = []
  }

  /** @returns {boolean} whether the encoder process is alive. */
  get running() {
    return this.child !== null && this.child.exitCode === null && !this.stopped
  }

  /**
   * Begin (or resume) the encoder.
   *
   * `--output-format=h264 -` is what makes this a stream rather than a file: it
   * writes the elementary stream to stdout as it is encoded, so the first frame
   * costs one adb handshake instead of a whole recording.
   *
   * `screenrecord` requires both dimensions — `WIDTHx0` is rejected outright —
   * so the device's real resolution is read once and the height derived from the
   * requested width, keeping the aspect ratio. The width is capped so a
   * 2760-pixel-tall display does not spend bandwidth on detail nobody sees at
   * panel width.
   * @param {object} [options] - stream options.
   * @param {number} [options.width] - requested width.
   * @param {number} [options.bitRate] - requested bits per second.
   * @returns {Promise<void>} resolves once the encoder has been spawned.
   */
  async start(options = {}) {
    if (this.stopped || this.running || this.starting) return
    this.starting = true
    this.startOptions = { ...(this.startOptions ?? {}), ...options }
    const width = Math.max(160, Math.min(2160, Math.round(options.width ?? 720)))
    const bitRate = Math.max(500_000, Math.min(50_000_000, Math.round(options.bitRate ?? 6_000_000)))
    // A cached resolution avoids an adb round trip on every restart; it is
    // re-read when absent and when a restart follows a rotation.
    // A previous host may have died holding the encoder; clear its leftovers before
    // trying to take the encoder ourselves.
    await this.#sweepStaleEncoders()
    // A stop() may have scheduled a release that is still running; let it finish so
    // it cannot target the encoder about to be spawned.
    if (this.releasing !== null) {
      await this.releasing
      this.releasing = null
    }
    // `fresh` on a restart: a rotation or a fold is exactly why the encoder died.
    const size = this.displaySize ?? (await displaySize(this.serial, { fresh: true }).catch(() => undefined))
    this.displaySize = size
    try {
      const height = size === undefined ? Math.round((width * 9) / 16) : Math.max(2, Math.round((width * size.height) / size.width))
      // Even dimensions keep the encoder on every device; odd sizes are refused
      // by some hardware encoders.
      const even = (value) => (value % 2 === 0 ? value : value - 1)
      const pidFile = encoderPidFile(this.serial)
      // Killing the previous encoder and recording this one happen in the same
      // device-side shell, on purpose: an asynchronous "release the old one" step
      // races with the new encoder's pid landing in the file, and could then kill
      // the encoder that had just started (which showed up as a restart loop).
      // Here the old pid is killed before the file is overwritten, atomically.
      const args = [
        'exec-out',
        `p=$(cat ${pidFile} 2>/dev/null); ` +
          `if [ -n "$p" ] && grep -qa screenrecord /proc/$p/cmdline 2>/dev/null; then kill -9 $p; fi; ` +
          // `$$` is the shell's pid, and `exec` keeps that pid when it becomes
          // screenrecord, so the file names the encoder exactly.
          `echo $$ > ${pidFile}; ` +
          `exec screenrecord --output-format=h264 --size ${even(width)}x${even(height)} --bit-rate ${bitRate} --time-limit 0 -`,
      ]
      this.codedSize = { width: even(width), height: even(height) }
      let child
      try {
        child = spawn(adb().path, ['-s', this.serial, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        this.lastError = String(error && error.message ? error.message : error)
        this.logger.warn(`screenrecord 启动失败：${this.lastError}`)
        return
      }
      this.child = child
      // `restarts` is deliberately NOT reset here: it counts restarts that have not
      // produced a picture yet. Resetting on every spawn made the threshold below
      // unreachable, so a failing encoder restarted forever at ~4/s.
      this.startedAt = Date.now()
      this.stats.startedAt = this.startedAt
      // A restart is a new elementary stream: the old SPS no longer describes it
      // and the old splitter holds a half picture.
      this.splitter = new AnnexBSplitter()

      child.stdout.on('data', (chunk) => this.#ingest(chunk))
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim()
        if (text !== '') this.lastError = text.slice(0, 400)
      })
      child.on('error', (error) => {
        this.lastError = String(error && error.message ? error.message : error)
        this.logger.warn(`screenrecord 进程错误：${this.lastError}`)
        this.#scheduleRestart()
      })
      child.on('close', (code) => {
        const tail = this.splitter.flush()
        for (const unit of tail) this.#emit(unit)
        this.child = null
        if (this.stopped) return
        // `--time-limit 0` means it should not end on its own; an exit is a
        // rotation, a screen off, or adb dropping. Restart, backing off so a
        // device that cannot stream at all does not spin.
        this.logger.info(`screenrecord 退出（code=${code}），将重启`)
        // A rotation changes the coded size, so the cached one is stale.
        this.displaySize = undefined
        this.#scheduleRestart()
      })
      this.logger.info(`开始串流 ${this.serial}（${even(width)}x${even(height)}, ${Math.round(bitRate / 1000)}kbps）`)
    } finally {
      this.starting = false
    }
  }

  /**
   * Kill encoders whose owning host process is gone.
   *
   * The pid file names the host process that created it. A host that dies without
   * unloading (a crash, a restart, a test that calls `process.exit`) leaves its
   * `screenrecord` running forever, and a leaked encoder holds the phone's encoder
   * so a later session cannot start one — which presents as a stream that never
   * produces a picture. A pid file whose host process is no longer alive on this
   * machine is therefore stale, and its encoder is killed.
   *
   * Files belonging to another live host are left alone: two hosts driving one
   * phone is unusual but not this function's business.
   * @returns {Promise<void>} resolves once the sweep finished.
   */
  async #sweepStaleEncoders() {
    if (this.swept) return
    this.swept = true
    let listing
    try {
      listing = await runAdb(
        ['shell', 'for f in /data/local/tmp/dsh-screenrecord-*.pid; do [ -e "$f" ] && echo "$f"; done'],
        { serial: this.serial, timeoutMs: 8000 },
      )
    } catch {
      return
    }
    const files = listing.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.endsWith('.pid'))
    for (const file of files) {
      const owner = /-(\d+)\.pid$/.exec(file)
      if (owner === null) continue
      const hostPid = Number(owner[1])
      if (hostPid === process.pid) continue
      let hostAlive = true
      try {
        process.kill(hostPid, 0)
      } catch (error) {
        hostAlive = error.code === 'EPERM'
      }
      if (hostAlive) continue
      try {
        await runAdb(
          [
            'shell',
            `p=$(cat ${file} 2>/dev/null); ` +
              `if [ -n "$p" ] && grep -qa screenrecord /proc/$p/cmdline 2>/dev/null; then kill -9 $p; fi; ` +
              `rm -f ${file}`,
          ],
          { serial: this.serial, timeoutMs: 8000 },
        )
      } catch {
        /* the device may be gone */
      }
    }
  }

  /**
   * End the device-side encoder this session started.
   *
   * The local adb client dying is not enough (that is how encoders leaked), so the
   * recorded pid is killed after its command line is checked. Best effort: a device
   * that vanished simply has nothing to kill.
   * @returns {Promise<void>} resolves once the attempt finished.
   */
  async #releaseEncoder() {
    // A release runs asynchronously (the caller is often a synchronous stop), and
    // if a restart spawns an encoder before it lands, the release reads the *new*
    // pid from the file and kills the encoder that had just started. Chaining the
    // promises lets `start` wait for any release still in flight.
    const next = (this.releasing ?? Promise.resolve()).then(() => this.#killRecordedEncoder()).catch(() => {})
    this.releasing = next
    return next
  }

  /** Kill whatever pid the device-side file names, if it is one of ours. */
  async #killRecordedEncoder() {
    const pidFile = encoderPidFile(this.serial)
    const command =
      `p=$(cat ${pidFile} 2>/dev/null); ` +
      `if [ -n "$p" ] && grep -qa screenrecord /proc/$p/cmdline 2>/dev/null; then kill $p 2>/dev/null; fi; ` +
      `rm -f ${pidFile}`
    try {
      await runAdb(['shell', command], { serial: this.serial, timeoutMs: 8000 })
    } catch {
      /* the device may already be gone */
    }
  }

  /**
   * Restart after an unexpected exit, with a bounded burst.
   */
  #scheduleRestart() {
    if (this.stopped || this.restartTimer !== null) return
    this.restarts += 1
    if (this.restarts > MAX_CONSECUTIVE_RESTARTS) {
      // Turn the two failures people actually hit into something actionable: a
      // locked screen (Android reports UNASSIGNED_LAYER_STACK) and a display the
      // encoder cannot read are not "unknown cause".
      const reason =
        this.lastError !== ''
          ? this.lastError
          : '编码器没有输出（设备可能处于锁屏/熄屏状态，或另一个屏幕录制正在占用编码器）'
      const hint =
        /UNASSIGNED_LAYER_STACK|display state/i.test(reason)
          ? '（设备屏幕已熄灭或显示状态异常：点亮屏幕后会自动恢复）'
          : ''
      this.lastError = `screenrecord 连续重启 ${MAX_CONSECUTIVE_RESTARTS} 次仍失败：${reason}${hint}`
      this.logger.warn(this.lastError)
      return
    }
    const delay = Math.min(4000, RESTART_DELAY_MS * this.restarts)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.stopped) return
      void this.start(this.startOptions ?? {})
    }, delay)
  }

  /**
   * Split inbound bytes into access units and fan them out.
   * @param {Buffer} chunk - bytes from the encoder.
   */
  #ingest(chunk) {
    this.stats.bytes += chunk.length
    for (const unit of this.splitter.push(chunk)) this.#emit(unit)
  }

  /**
   * Publish one access unit to every subscriber.
   * @param {Buffer} unit - one picture, Annex-B.
   */
  #emit(unit) {
    if (unit.length === 0) return
    // Only the first unit carries the SPS; remember it so a client that joins
    // mid-stream can configure its decoder without waiting for a rotation.
    // A unit proves this encoder works, so the failure streak ends here — and the
    // previous failure's text is no longer the current state of the session.
    this.restarts = 0
    this.lastError = ''
    const description = describeAccessUnit(unit)
    if (description !== undefined && description.width > 0) {
      // Broadcast only when the description actually changes. Every `screenrecord`
      // restart re-emits SPS/PPS, and `attach` already replays the current one to
      // a joining client — sending it again per unit would rebuild the browser's
      // decoder twice in a row and drop the frame in flight.
      const signature = `${description.codec}:${description.width}x${description.height}`
      if (this.lastConfigureSig !== signature) {
        this.lastConfigureSig = signature
        this.description = description
        const message = this.#configureMessage(description)
        for (const subscriber of this.subscribers) {
          try {
            subscriber.sendJson(message)
            // The client just rebuilt its decoder, which now requires a keyframe.
            subscriber.needsKey = true
          } catch {
            /* a dead subscriber is dropped by its own close handler */
          }
        }
      }
    }
    const keyframe = isKeyframeUnit(unit)
    this.unitsOut += 1
    this.stats.units += 1
    this.stats.lastUnitAt = Date.now()
    this.stats.bitrate = Math.round(
      (this.stats.bytes * 8) / Math.max(1, (Date.now() - this.stats.startedAt) / 1000),
    )
    this.#trackFps()
    this.bytesOut += unit.length
    // Paused keeps the encoder running (so resuming is instant) but stops the
    // wires: the panel asked to freeze, not to tear the stream down.
    if (this.paused) return
    for (const subscriber of this.subscribers) {
      // A subscriber that has not seen a keyframe yet must not be handed deltas:
      // its decoder would reject them and paint nothing.
      if (subscriber.needsKey === true) {
        if (!keyframe) continue
        subscriber.needsKey = false
      }
      try {
        subscriber.sendBytes(stampUnit(unit))
      } catch {
        /* covered by the subscriber's own teardown */
      }
    }
  }

  /**
   * Keep a one-second sliding count of pictures, reported to the panel.
   */
  #trackFps() {
    const now = Date.now()
    this.fpsWindow.push(now)
    while (this.fpsWindow.length > 0 && now - this.fpsWindow[0] > 1000) this.fpsWindow.shift()
    this.stats.fps = this.fpsWindow.length
  }

  /**
   * Attach a WebSocket client.
   * @param {StreamSubscriber} subscriber - the client.
   * @returns {() => void} detach.
   */
  attach(subscriber) {
    // A session stopped by the idle timeout is waiting to be wanted again; one
    // that was disposed is finished for good.
    if (this.disposed) return () => {}
    this.revive()
    this.subscribers.add(subscriber)
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    // Opening the pane is the moment the user expects to see the screen. A phone
    // left alone has dozed into its always-on display, and `screenrecord` then
    // encodes that instead of the app — the pane looked broken until the power
    // button was pressed. Once per session, and never blocking the attach.
    if (!this.wokeOnce) {
      this.wokeOnce = true
      void this.#wakeDevice()
    }
    if (!this.running && !this.starting) void this.start(this.startOptions ?? {})
    // Tell the joiner the stream's shape. Its decoder is created here and, like
    // any fresh WebCodecs decoder, refuses a delta until it has seen a keyframe —
    // so replaying "the newest picture" was actively wrong: that picture is almost
    // always a P-frame, and the panel answered with
    // "A key frame is required after configure()".
    if (this.description !== undefined) {
      try {
        subscriber.sendJson(this.#configureMessage(this.description))
      } catch {
        /* ignore */
      }
    }
    // Hold delta units back from this subscriber until the encoder produces an
    // IDR. Replaying an older keyframe instead would be worse than a brief wait:
    // the live deltas that follow reference pictures this client never decoded, so
    // it would paint garbage until the next keyframe anyway.
    subscriber.needsKey = true
    // Forced: a joiner paints nothing until this lands, so the throttle that
    // protects against a resync storm must not hold it back.
    if (this.running) this.requestKeyframe(true)
    return () => this.detach(subscriber)
  }

  /**
   * Wake the device so the pane's first picture is the app, not the lock screen.
   *
   * The read is cheap and tells the truth about the panel: only when power says
   * the device is not awake are the two input commands sent. A failure here must
   * never stop the stream, so everything is swallowed with a warning — waking is
   * a nicety, not a precondition.
   * @returns {Promise<void>} resolves when the attempt finished.
   */
  async #wakeDevice() {
    try {
      const power = (await runAdb(['shell', 'dumpsys power'], { serial: this.serial, timeoutMs: 8000 })).stdout.toString('utf8')
      if (/mWakefulness=Awake/.test(power)) return
      await runAdb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], { serial: this.serial, timeoutMs: 8000 })
      // A wake leaves the keyguard up, so the app would still be behind it.
      await runAdb(['shell', 'wm', 'dismiss-keyguard'], { serial: this.serial, timeoutMs: 8000 })
      this.logger.info(`面板接入时唤醒了设备 ${this.serial}`)
    } catch (error) {
      this.logger.warn(`唤醒设备失败（${this.serial}）：${String(error && error.message ? error.message : error)}`)
    }
  }

  /**
   * Detach a client; the encoder stops once nothing has wanted it for a while.
   * @param {StreamSubscriber} subscriber - the client.
   */
  detach(subscriber) {
    this.subscribers.delete(subscriber)
    if (this.subscribers.size === 0 && !this.stopped) {
      if (this.idleTimer !== null) clearTimeout(this.idleTimer)
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null
        if (this.subscribers.size === 0) this.stop('空闲超时')
      }, IDLE_GRACE_MS)
      // Do not hold the host process open just to time out an idle stream.
      this.idleTimer.unref?.()
    }
  }

  /**
   * Note the stream options so a restart reproduces them.
   * @param {object} options - `{width, bitRate}`.
   */
  configure(options) {
    this.startOptions = { ...(this.startOptions ?? {}), ...options }
  }

  /**
   * The `configure` message for a description.
   *
   * Every frame on the wire carries an eight-byte epoch stamp, so every way of
   * describing the stream has to say so — including the one sent to a client that
   * joins a stream already in progress. When that message omitted `stamped`, the
   * client parsed the stamp as stream data and painted nothing, and the encoder
   * restart that followed did not help because the description itself had not
   * changed, so no new `configure` was broadcast.
   * @param {object} description - the parsed SPS.
   * @returns {object} the message to send.
   */
  #configureMessage(description) {
    return { type: 'configure', ...description, serial: this.serial, stamped: true }
  }

  /**
   * Ask the encoder for a fresh keyframe by restarting it — `screenrecord` has
   * no keyframe command, and a restart is cheap (~250 ms) compared with a client
   * waiting for the natural interval.
   * @returns {boolean} whether a keyframe was requested.
   */
  requestKeyframe(force = false) {
    const now = Date.now()
    // A joining client has nothing to show until an IDR arrives, so it may not wait
    // out the throttle; an ordinary resync request may.
    if (!force && now - this.lastKeyframeRequest < KEYFRAME_INTERVAL_MS) return false
    this.lastKeyframeRequest = now
    if (!this.running) return false
    try {
      this.child?.kill('SIGKILL')
    } catch {
      return false
    }
    return true
  }

  /**
   * The state the panel renders.
   * @returns {object} a snapshot.
   */
  snapshot() {
    return {
      serial: this.serial,
      running: this.running,
      subscribers: this.subscribers.size,
      description: this.description ?? null,
      error: this.lastError,
      restarts: this.restarts,
      stats: { ...this.stats },
    }
  }

  /**
   * Stop the encoder and drop every client.
   *
   * This is a *recoverable* stop: the next subscriber revives the stream, which
   * is what the idle timeout needs. The panel unmounts whenever the user
   * switches conversations or collapses the column, and the encoder should not
   * be respawned for a pane nobody is looking at — but when they come back, the
   * stream must start again. Making this permanent (the first behaviour) meant a
   * pane left alone for 90 seconds could never show a picture again: the host
   * kept returning the cached, dead session, every reconnect attached to
   * something that refused to start, and the panel sat on "正在重连" forever.
   * Use {@link dispose} for the one case that really is final.
   * @param {string} [reason] - why, for the log.
   */
  stop(reason = '停止') {
    if (this.stopped) return
    this.pauseEncoder()
    // The local client is gone, but the device-side encoder may not be; the next
    // start would kill it anyway, and doing it now keeps an idle device idle.
    void this.#releaseEncoder()
    this.stopped = true
    this.stoppedReason = reason
    this.logger.info(`串流暂停 ${this.serial}（${reason}），共 ${this.unitsOut} 帧 / ${this.bytesOut} 字节；有订阅者时会自动恢复`)
  }

  /**
   * Stop the encoder without marking the session final.
   *
   * Split out from {@link stop} so both a recoverable stop and a dispose share
   * one shutdown path: kill the child, cancel timers, drop subscribers.
   */
  /**
   * Stop encoding because nobody is looking, but keep every subscriber attached.
   *
   * A hidden pane is not a closed one: closing subscribers would make the panel
   * reconnect and loop. The device encoder is still released, which is the point —
   * decoding a stream nobody displays burns battery and holds the phone's encoder.
   */
  pauseStreaming() {
    if (this.paused) return
    this.paused = true
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.child !== null) {
      // Kill the device-side encoder through the pid file as well: killing the local
      // adb process alone leaves `screenrecord` running on the phone.
      void this.#releaseEncoder()
      try {
        this.child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      this.child = null
    }
    this.starting = false
    this.stats.fps = 0
    this.fpsWindow = []
    this.logger.info(`串流暂停（面板不可见）${this.serial}`)
  }

  /** Resume after {@link pauseStreaming}. */
  resumeStreaming() {
    if (!this.paused) return
    this.paused = false
    this.logger.info(`串流继续 ${this.serial}`)
    if (!this.running && !this.starting) void this.start(this.startOptions ?? {})
  }

  pauseEncoder() {
    this.paused = false
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    try {
      this.child?.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    this.child = null
    this.starting = false
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.close()
      } catch {
        /* ignore */
      }
    }
    this.subscribers.clear()
  }

  /**
   * Bring a stopped session back to life.
   *
   * Called by {@link attach}, so a pane that reconnects after any length of
   * absence gets a stream rather than a corpse.
   */
  revive() {
    // Nothing may stay paused across a revival: the client that paused is gone.
    this.paused = false
    if (!this.stopped) return
    this.stopped = false
    this.stoppedReason = ''
    this.restarts = 0
    // A fresh elementary stream: the cached SPS and the newest picture describe
    // the encoder that just exited, not the one about to start.
    this.description = undefined
    this.lastConfigureSig = ''
    this.splitter = new AnnexBSplitter()
    this.displaySize = undefined
    this.fpsWindow = []
    this.stats = { startedAt: 0, bytes: 0, units: 0, fps: 0, bitrate: 0, lastUnitAt: 0 }
    this.logger.info(`串流恢复 ${this.serial}`)
  }

  /**
   * Tear the session down for good. Only a plugin unload uses this.
   * @param {string} [reason] - why, for the log.
   */
  dispose(reason = '插件卸载') {
    this.pauseEncoder()
    void this.#releaseEncoder()
    this.stopped = true
    this.disposed = true
    this.logger.info(`串流结束 ${this.serial}（${reason}），共 ${this.unitsOut} 帧 / ${this.bytesOut} 字节`)
  }
}
