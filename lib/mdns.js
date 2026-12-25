/**
 * On-demand adb mDNS scanning for wireless-debugging ports.
 *
 * Android's "Wireless debugging" screen shows a random high port that changes
 * whenever the switch is toggled. adb advertises that endpoint as an
 * `_adb-tls-connect._tcp` mDNS service, but a server that was already running
 * when the phone toggled the switch does not necessarily open a transport by
 * itself. This connector is deliberately not a background poller: nothing runs
 * until the panel's manual "重新扫描设备" action calls {@link MdnsAutoConnector.scan}.
 *
 * A scan reads `adb mdns services` once, calls `adb connect` for each advertised
 * TLS endpoint that is not already online, and verifies the result through
 * `adb devices`. Only `_adb-tls-connect._tcp` is considered:
 * `_adb-tls-pairing._tcp` needs a one-time pairing code, and `_adb._tcp` is the
 * legacy `adb tcpip` service.
 *
 * @module dsh-android/mdns
 */
import { runAdb } from './adb.js'
import { parseDevices } from './devices.js'

/** The mDNS service type Android uses for an already-paired wireless debug port. */
export const MDNS_TLS_CONNECT_SERVICE = '_adb-tls-connect._tcp'

/** Default per-step ceilings; a manual scan should report rather than hang forever. */
const DEFAULTS = {
  commandTimeoutMs: 5000,
  connectTimeoutMs: 15_000,
  onlineWaitMs: 3000,
  onlinePollMs: 250,
}

/**
 * @param {unknown} value - a configured number.
 * @param {number} fallback - used when the value is not positive and finite.
 * @returns {number} the usable number.
 */
function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * @param {unknown} error - a caught value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return String(error && error.message ? error.message : error)
}

/**
 * Parse `adb mdns services` into structured entries.
 * @param {string} text - the command's stdout.
 * @returns {Array<{name: string, type: string, endpoint: string}>} valid discovered services.
 */
export function parseMdnsServices(text) {
  const services = []
  if (typeof text !== 'string') return services
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('List of discovered')) continue
    if (trimmed.startsWith('*')) continue // daemon start-up banners
    const parts = trimmed.split(/\s+/)
    if (parts.length < 3) continue
    const [name, rawType, endpoint] = parts
    // adb normally omits the DNS trailing dot, but an mDNS responder may include it.
    const type = rawType.replace(/\.$/, '')
    const match = /^(\[[^\]]+\]|[0-9A-Za-z._-]+):(\d{1,5})$/.exec(endpoint)
    if (match === null) continue
    const port = Number(match[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    services.push({ name, type, endpoint })
  }
  return services
}

/**
 * The wireless-debugging endpoints worth auto-connecting, deduplicated.
 * @param {string} text - `adb mdns services` stdout.
 * @returns {string[]} `host:port` endpoints in discovery order.
 */
export function tlsConnectEndpoints(text) {
  const endpoints = []
  for (const service of parseMdnsServices(text)) {
    if (service.type !== MDNS_TLS_CONNECT_SERVICE) continue
    if (!endpoints.includes(service.endpoint)) endpoints.push(service.endpoint)
  }
  return endpoints
}

/**
 * Performs one explicit mDNS scan and auto-connects the endpoints it discovers.
 * There is no timer and no polling loop; calling {@link scan} is the only trigger.
 */
export class MdnsAutoConnector {
  /**
   * @param {object} [options] - wiring and timeouts (all timings are milliseconds).
   * @param {typeof runAdb} [options.run] - adb runner, injectable for tests.
   * @param {{info: (message: string) => void, warn: (message: string) => void}} [options.logger] - where attempts are reported.
   */
  constructor(options = {}) {
    this.run = typeof options.run === 'function' ? options.run : runAdb
    this.logger = options.logger ?? { info: () => {}, warn: () => {} }
    this.commandTimeoutMs = positive(options.commandTimeoutMs, DEFAULTS.commandTimeoutMs)
    this.connectTimeoutMs = positive(options.connectTimeoutMs, DEFAULTS.connectTimeoutMs)
    this.onlineWaitMs = positive(options.onlineWaitMs, DEFAULTS.onlineWaitMs)
    this.onlinePollMs = positive(options.onlinePollMs, DEFAULTS.onlinePollMs)
    this.sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /** Endpoints explicitly disconnected by the plugin; do not reconnect them. */
    this.suppressed = new Set()
    /** The scan in progress, so a double click cannot duplicate connections. */
    this.pending = null
  }

  /**
   * Stop auto-connecting one endpoint, e.g. after the plugin's "switch back to
   * USB" explicitly disconnected it. A different (rotated) port is not affected.
   * @param {string} endpoint - the serial to ignore.
   */
  suppress(endpoint) {
    if (typeof endpoint !== 'string' || endpoint === '') return
    this.suppressed.add(endpoint)
  }

  /**
   * Scan adb mDNS once, connect every newly advertised TLS endpoint and wait for
   * their adb transports to come online. A scan already in flight is shared.
   * @returns {Promise<{ok: true, discovered: string[], connected: string[], failed: Array<{endpoint: string, error: string}>, skipped: string[]}|{ok: false, error: string}>}
   *   what was found, what came online, what failed and what was already online
   *   (or suppressed).
   */
  scan() {
    if (this.pending !== null) return this.pending
    const promise = this.performScan()
    this.pending = promise
    const clear = () => {
      if (this.pending === promise) this.pending = null
    }
    promise.then(clear, clear)
    return promise
  }

  /**
   * @returns {Promise<object>} the scan summary; never throws.
   */
  async performScan() {
    let snapshot
    try {
      snapshot = await this.run(['mdns', 'services'], { timeoutMs: this.commandTimeoutMs })
    } catch (error) {
      return { ok: false, error: `adb mDNS 扫描失败：${messageOf(error)}` }
    }
    if (snapshot.code !== 0) {
      const output = `${snapshot.stdout?.toString('utf8') ?? ''}${snapshot.stderr ?? ''}`.trim()
      return { ok: false, error: `adb mDNS 扫描失败：${output || `退出码 ${snapshot.code}`}` }
    }
    const discovered = tlsConnectEndpoints(snapshot.stdout?.toString('utf8') ?? '')
    const candidates = discovered.filter((endpoint) => !this.suppressed.has(endpoint))
    if (candidates.length === 0) {
      return { ok: true, discovered, connected: [], failed: [], skipped: [] }
    }

    let online
    try {
      online = await this.onlineSerials()
    } catch (error) {
      return { ok: false, error: `读取设备列表失败：${messageOf(error)}` }
    }

    const connected = []
    const failed = []
    const skipped = []
    const attempts = []
    for (const endpoint of candidates) {
      if (online.has(endpoint)) {
        skipped.push(endpoint)
        continue
      }
      attempts.push(
        this.attempt(endpoint).then((result) => {
          if (result.ok) connected.push(endpoint)
          else failed.push({ endpoint, error: result.error })
        }),
      )
    }
    await Promise.all(attempts)
    return { ok: true, discovered, connected, failed, skipped }
  }

  /**
   * @returns {Promise<Set<string>>} serials currently in state `device`.
   */
  async onlineSerials() {
    const result = await this.run(['devices'], { timeoutMs: this.commandTimeoutMs })
    if (result.code !== 0) {
      const output = `${result.stdout?.toString('utf8') ?? ''}${result.stderr ?? ''}`.trim()
      throw new Error(output || `退出码 ${result.code}`)
    }
    return new Set(
      parseDevices(result.stdout?.toString('utf8') ?? '')
        .filter((entry) => entry.state === 'device')
        .map((entry) => entry.serial),
    )
  }

  /**
   * Attempt one endpoint.
   * @param {string} endpoint - `host:port`.
   * @returns {Promise<{ok: true}|{ok: false, error: string}>} the outcome.
   */
  async attempt(endpoint) {
    this.logger.info(`mDNS 发现无线调试 ${endpoint}，尝试自动连接`)
    let ok = false
    let message = ''
    try {
      const result = await this.run(['connect', endpoint], { timeoutMs: this.connectTimeoutMs })
      const output = `${result.stdout?.toString('utf8') ?? ''}${result.stderr ?? ''}`.trim()
      message = output || `退出码 ${result.code}`
      // adb connect can exit non-zero on a failed handshake, but also sometimes
      // exits zero after printing a failure. Check both, then verify the device
      // actually reaches `device` (an unauthorized phone stays `unauthorized`).
      ok = result.code === 0 && !/failed|cannot|unable|refused|error/i.test(output)
      if (ok) {
        ok = await this.waitOnline(endpoint)
        if (!ok) message = '连接后设备未上线（可能尚未授权调试）'
      }
    } catch (error) {
      message = messageOf(error)
    }
    if (ok) {
      this.logger.info(`mDNS 已自动连接 ${endpoint}`)
      return { ok: true }
    }
    this.logger.warn(`mDNS 自动连接 ${endpoint} 失败（${message || '无输出'}）`)
    return { ok: false, error: message || '无输出' }
  }

  /**
   * Wait until adb reports the serial as an online device.
   * @param {string} endpoint - the serial to look for.
   * @returns {Promise<boolean>} whether it came online before the deadline.
   */
  async waitOnline(endpoint) {
    const deadline = Date.now() + this.onlineWaitMs
    for (;;) {
      try {
        const online = await this.onlineSerials()
        if (online.has(endpoint)) return true
      } catch {
        // Treat a transient probe failure like "not online yet".
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      await this.sleep(Math.min(this.onlinePollMs, remaining))
    }
  }
}
