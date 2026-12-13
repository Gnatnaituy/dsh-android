/**
 * The device-side touch injector, driven from the host.
 *
 * Why this exists rather than `input motionevent`: that command launches a JVM on
 * the device for **every** event (~33 ms each), which caps a live drag at about
 * 30 updates a second and makes taps wait in line behind their own startup.
 *
 * Writing evdev directly would be sub-millisecond but is not reachable unrooted:
 * `/dev/input` is SELinux-protected for shell, `sendevent` is denied, and
 * `/dev/uinput` cannot be opened either.
 *
 * What is reachable is the *same* input-service binder call that `input` itself
 * uses — shell is allowed to make it, the expense is only the JVM around it. So
 * this module runs one long-lived `app_process` holding that binder connection
 * and streams events into its stdin. MEASURED on a PKB110: 0.64 ms per event,
 * ~1550 events/s, against 33 ms and ~30/s.
 *
 * The dex is shipped prebuilt (`resources/injector/injector.dex`, ~4 KB) and is
 * version independent: it reaches the service through reflection, so one build
 * serves every Android release. `tools/build-injector.mjs` regenerates it.
 *
 * Everything here degrades to the `input` command when the injector cannot start,
 * so a device that refuses it still works, just at the old rate.
 *
 * @module dsh-android/touch-injector
 */
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { adb, runAdb } from './adb.js'

/** The shipped dex, both as a local file and where it lands on the device. */
const LOCAL_DEX = join(dirname(fileURLToPath(import.meta.url)), '..', 'resources', 'injector', 'injector.dex')
const REMOTE_DEX = '/data/local/tmp/dsh-injector.dex'
/** How long to wait for the injector's READY line. */
const READY_TIMEOUT_MS = 6000
/** Start attempts before this device is left to the `input` fallback. */
const MAX_START_ATTEMPTS = 3
/** A ping is answered this many milliseconds after the process is written to. */
const PING = 'P'

/**
 * One device's injector session.
 */
class Session {
  /**
   * @param {string} serial - the device.
   * @param {object} logger - `{info, warn}` sink.
   */
  constructor(serial, logger) {
    this.serial = serial
    this.logger = logger
    this.child = null
    this.ready = false
    this.starting = null
    this.attempts = 0
    this.disabled = false
    this.lastError = ''
    this.sent = 0
    /** Buffered stdout, scanned for READY / ERR / PONG. */
    this.output = ''
    this.pongWaiters = []
  }

  /** @returns {boolean} whether events can be written right now. */
  get available() {
    return this.ready && this.child !== null && this.child.exitCode === null
  }

  /**
   * Make the session usable, pushing the dex and starting the process if needed.
   * Concurrent callers share one attempt.
   * @returns {Promise<boolean>} whether the injector is available.
   */
  async ensureReady() {
    if (this.available) return true
    if (this.disabled) return false
    if (this.starting !== null) return this.starting
    this.starting = this.#start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  /**
   * Push the dex and spawn the process.
   * @returns {Promise<boolean>} whether it reached READY.
   */
  async #start() {
    this.attempts += 1
    if (this.attempts > MAX_START_ATTEMPTS) {
      this.disabled = true
      this.logger.warn(`注入进程启动失败 ${MAX_START_ATTEMPTS} 次，改用 input 回退：${this.lastError}`)
      return false
    }
    try {
      await this.#installDex()
    } catch (error) {
      this.lastError = String(error && error.message ? error.message : error)
      return false
    }
    let localDexSize
    try {
      localDexSize = statSync(LOCAL_DEX).size
    } catch {
      localDexSize = 0
    }
    if (localDexSize === 0) {
      this.disabled = true
      this.logger.warn('缺少 injector.dex，改用 input 回退')
      return false
    }
    let child
    try {
      // `app_process` is how the `input` command itself runs Java on the device:
      // the shell user may do it, and the hidden API blocklist does not apply.
      child = spawn(adb().path, ['-s', this.serial, 'shell', `CLASSPATH=${REMOTE_DEX} app_process /system/bin dsh.Injector`], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.lastError = String(error && error.message ? error.message : error)
      return false
    }
    this.child = child
    this.output = ''
    this.ready = false

    const ready = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS)
      const scan = () => {
        if (this.output.includes('READY')) {
          clearTimeout(timer)
          resolve(true)
        } else if (this.output.includes('ERR')) {
          clearTimeout(timer)
          this.lastError = this.output.trim()
          resolve(false)
        }
      }
      this.onOutput = scan
    })
    child.stdout.on('data', (chunk) => {
      this.output += chunk.toString('utf8')
      if (this.output.length > 8192) this.output = this.output.slice(-4096)
      this.onOutput?.()
      if (this.output.includes('PONG')) {
        const waiters = this.pongWaiters
        this.pongWaiters = []
        for (const resolve of waiters) resolve(true)
        this.output = this.output.replace(/PONG/g, '')
      }
    })
    child.stderr.on('data', () => {})
    child.on('exit', () => {
      const wasReady = this.ready
      this.child = null
      this.ready = false
      if (wasReady) this.logger.info(`注入进程退出（${this.serial}）`)
    })
    child.on('error', (error) => {
      this.lastError = String(error && error.message ? error.message : error)
      this.child = null
      this.ready = false
    })

    const ok = await ready
    // A process that never reported READY is not usable; drop it so the next
    // attempt starts clean rather than writing into a dead pipe.
    if (!ok && this.child !== null) {
      try {
        this.child.kill()
      } catch {
        /* already gone */
      }
      this.child = null
    }
    this.ready = ok
    if (ok) {
      this.attempts = 0
      this.logger.info(`注入进程就绪（${this.serial}）`)
    } else if (this.lastError === '') {
      this.lastError = '注入进程未在超时内就绪'
    }
    return ok
  }

  /** Copy the dex in when the device's copy is missing or a different size. */
  async #installDex() {
    const localSize = statSync(LOCAL_DEX).size
    // Compare sizes rather than hashing: the dex is a build artifact whose size
    // changes whenever it changes, and this runs once per stream start.
    const probe = await runAdb(['shell', `stat -c %s ${REMOTE_DEX} 2>/dev/null || echo 0`], { serial: this.serial, timeoutMs: 10_000 })
    const remoteSize = Number(probe.stdout.toString('utf8').trim()) || 0
    if (remoteSize === localSize) return
    const pushed = await runAdb(['push', LOCAL_DEX, REMOTE_DEX], { serial: this.serial, timeoutMs: 30_000 })
    if (pushed.code !== 0) throw new Error(`推送注入器失败：${pushed.stderr.trim() || `退出码 ${pushed.code}`}`)
    // `app_process` refuses a world-writable class path on some releases; make it
    // readable but not writable, which is the shape the shell command expects.
    await runAdb(['shell', `chmod 644 ${REMOTE_DEX}`], { serial: this.serial, timeoutMs: 10_000 }).catch(() => {})
  }

  /**
   * Write one protocol line.
   * @param {string} line - e.g. `D 600 1200`.
   * @returns {boolean} whether it was written.
   */
  #write(line) {
    if (!this.available) return false
    try {
      this.child.stdin.write(`${line}\n`)
      this.sent += 1
      return true
    } catch {
      return false
    }
  }

  /**
   * Ask the device to echo, which proves the pipe end to end.
   * @returns {Promise<boolean>} whether it answered in time.
   */
  ping() {
    if (!this.available) return Promise.resolve(false)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000)
      this.pongWaiters.push((ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.#write(PING)
    })
  }

  /** @param {number} x - pixels. @param {number} y - pixels. @returns {boolean} written. */
  tap(x, y) {
    return this.#write(`T ${Math.round(x)} ${Math.round(y)}`)
  }

  /** @param {number} x - pixels. @param {number} y - pixels. @returns {boolean} written. */
  down(x, y) {
    return this.#write(`D ${Math.round(x)} ${Math.round(y)}`)
  }

  /** @param {number} x - pixels. @param {number} y - pixels. @returns {boolean} written. */
  move(x, y) {
    return this.#write(`M ${Math.round(x)} ${Math.round(y)}`)
  }

  /** @param {number} x - pixels. @param {number} y - pixels. @returns {boolean} written. */
  up(x, y) {
    return this.#write(`U ${Math.round(x)} ${Math.round(y)}`)
  }

  /**
   * Move one pointer of a multi-touch gesture.
   *
   * Two fingers cannot be expressed with the single-pointer commands: the device
   * needs ACTION_POINTER_DOWN/UP with a pointer id and a shared down time, which is
   * what the injector's `G` line carries.
   * @param {number} action - 0 down, 1 move, 2 up, 3 cancel.
   * @param {number} id - pointer id, 0..4.
   * @param {number} x - pixels.
   * @param {number} y - pixels.
   * @returns {boolean} whether it was written.
   */
  pointer(action, id, x, y) {
    return this.#write(`G ${action} ${id} ${Math.round(x)} ${Math.round(y)}`)
  }

  /**
   * The state reported to the diagnostics surface.
   * @returns {object} a snapshot.
   */
  snapshot() {
    return {
      serial: this.serial,
      available: this.available,
      disabled: this.disabled,
      attempts: this.attempts,
      events: this.sent,
      error: this.lastError,
    }
  }

  /** Stop the injector. */
  stop() {
    if (this.child !== null) {
      try {
        this.child.stdin.write('Q\n')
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
  }
}

/** One session per device serial. */
const sessions = new Map()

/**
 * The injector session for a device, created on first use.
 * @param {string} serial - the device.
 * @param {object} [logger] - `{info, warn}` sink.
 * @returns {Session} the session.
 */
export function injectorFor(serial, logger = { info() {}, warn() {} }) {
  let session = sessions.get(serial)
  if (session === undefined) {
    session = new Session(serial, logger)
    sessions.set(serial, session)
  }
  return session
}

/**
 * Start the injector ahead of the first touch.
 * @param {string} serial - the device.
 * @param {object} [logger] - log sink.
 * @returns {Promise<boolean>} whether it came up.
 */
export async function warmInjector(serial, logger) {
  return injectorFor(serial, logger).ensureReady()
}

/**
 * Diagnostics for every device, for the panel's detail view.
 * @returns {object[]} one snapshot per device.
 */
export function injectorStates() {
  return [...sessions.values()].map((session) => session.snapshot())
}

/**
 * Stop one device's injector, or all of them.
 * @param {string} [serial] - one device, or every device when omitted.
 */
export function stopInjectors(serial) {
  if (serial === undefined) {
    for (const session of sessions.values()) session.stop()
    sessions.clear()
    return
  }
  const session = sessions.get(serial)
  if (session !== undefined) {
    session.stop()
    sessions.delete(serial)
  }
}
