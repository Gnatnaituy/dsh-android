/**
 * Host half of dsh-android.
 *
 * Three jobs, in the order they matter:
 *
 *   1. **Stream** — own one {@link DeviceStream} per device and serve its raw
 *      H.264 to the panel over a WebSocket upgrade. This is 方案A: the device's
 *      hardware encoder produces the pictures once, the browser's WebCodecs
 *      `VideoDecoder` consumes them, and nothing in between transcodes. The
 *      previous shape (a `screencap -p` PNG loop) measured ~4 fps at ~600 KB/s;
 *      this one measures ~116 fps at ~660 KB/s on the same 120 Hz phone.
 *   2. **Control** — the panel's own taps, keys and scrolls go through exactly
 *      the same functions as the agent's tools, so what the user sees them do and
 *      what the agent does cannot drift apart.
 *   3. **Agent tools** — the `android_*` set, registered with `ctx.tools`, each
 *      one naming its failure in terms of what to do next (install adb, accept
 *      the debug prompt, pass a serial when two devices are connected).
 *
 * A missing adb or no device is never a load failure: the plugin still loads,
 * every tool registers, and each call explains what is missing.
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { adb, adbOrThrow, deviceText, runAdb } from './adb.js'
import { MdnsAutoConnector } from './mdns.js'
import { DeviceStream } from './stream.js'
import { WebSocketPeer } from './websocket.js'
import { deviceIdentity, displaySize, kindOf, listDevices, listAvds, resolveTarget } from './devices.js'
import {
  cancelDrag,
  closeChannels,
  dragEnd,
  dragMove,
  dragStart,
  keyFast,
  pinchEnd,
  pinchMove,
  pinchStart,
  scrollFast,
  swipeFast,
  hasFastTouch,
  tapFast,
  textFast,
  warmChannel,
} from './input-channel.js'
import { injectorFor, stopInjectors, warmInjector } from './touch-injector.js'
import { registerTools } from './tools.js'
import {
  inputText,
  pressKey,
  scroll,
  screenSize,
  screenshotPng,
  pngSize,
  tap,
  readUiTree,
} from './device-ops.js'

/** The plugin id: the loader entry name, the client bundle id, the route prefix. */
export const name = 'dsh-android'

/** Services this plugin needs before `apply` runs. */
export const inject = ['webServer', 'tools']

/** Route prefix for this plugin's HTTP surface. */
const ROUTE = '/dsh-android'

/** The upgrade path the panel's WebSocket connects to. */
const STREAM_PATH = `${ROUTE}/stream`

/**
 * @param {string} message - diagnostic text.
 */
function logInfo(message) {
  console.info(`[${name}] ${message}`)
}

/**
 * @param {string} message - warning text.
 */
function logWarn(message) {
  console.warn(`[${name}] ${message}`)
}

// ---------------------------------------------------------- live logcat ring

/** Entries kept per device, so a long-running collector cannot grow the host heap. */
const LOG_RING_MAX = 2000
/** Longest single stored line; a malformed line must not fill the ring by itself. */
const LOG_TEXT_MAX = 2000
/** Severity order for `minLevel`; `A` (assert) sorts above `F`. */
const LOG_SEVERITY = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 6 }
/** `logcat -v epoch`: ` 1699999999.123  1000  1000 I Tag     : message`. */
const LOGCAT_EPOCH = /^\s*(\d{9,}(?:\.\d+)?)\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+(.*)$/

/**
 * Parse one line of `logcat -v epoch`.
 * @param {string} line - a line without its terminating newline.
 * @returns {{t: number, level: string, tag: string, text: string}} the entry.
 */
function parseLogcatLine(line) {
  const match = LOGCAT_EPOCH.exec(line)
  if (match === null) {
    // Separators (`--------- beginning of main`) and other banners carry no
    // fields; they keep a `-` level so the drawer can render them as separators.
    return { t: Date.now() / 1000, level: '-', tag: '', text: line.trim().slice(0, LOG_TEXT_MAX) }
  }
  const rest = match[5]
  const colon = rest.indexOf(':')
  const tag = (colon === -1 ? rest : rest.slice(0, colon)).trim()
  const text = (colon === -1 ? '' : rest.slice(colon + 1).replace(/^\s/, '')).slice(0, LOG_TEXT_MAX)
  return { t: Number(match[1]), level: match[4], tag, text }
}

// ------------------------------------------------------- device settings plan

/** Screen recordings remembered at once; `screenrecord` stops itself after 3 min. */
const RECORDING_MAX = 8
/** A recording older than this is a leftover, not something stop() can finish. */
const RECORDING_STALE_MS = 5 * 60_000

/**
 * Validate one `device.set` request and turn it into device-side shell commands.
 *
 * The panel sends only a key and a value, so this is the one place that decides
 * what a value is allowed to be. Validation happens before any adb call: a typo
 * must come back as a message, not as a `settings put` that silently does nothing.
 * @param {string} key - the setting name.
 * @param {unknown} value - the requested value.
 * @returns {{ok: true, value: unknown, commands: string[], note?: string}|{ok: false, error: string}} the plan.
 */
function planDeviceSetting(key, value) {
  switch (key) {
    case 'nightMode': {
      const mode = typeof value === 'string' ? value.trim().toLowerCase() : ''
      if (mode !== 'auto' && mode !== 'yes' && mode !== 'no') {
        return { ok: false, error: `nightMode 只能是 auto、yes 或 no（收到 ${String(value)}）` }
      }
      return { ok: true, value: mode, commands: [`cmd uimode night ${mode}`] }
    }
    case 'fontScale': {
      const scale = Number(value)
      if (!Number.isFinite(scale) || scale < 0.5 || scale > 2) {
        return { ok: false, error: 'fontScale 需要在 0.5 到 2 之间' }
      }
      return { ok: true, value: scale, commands: [`settings put system font_scale ${scale}`] }
    }
    case 'density': {
      if (value === 0 || value === '0' || value === 'reset') {
        return { ok: true, value: 0, commands: ['wm density reset'] }
      }
      const density = Number(value)
      if (!Number.isInteger(density) || density < 120 || density > 1000) {
        return { ok: false, error: 'density 需要是 120 到 1000 的整数，或传 0/reset 恢复默认' }
      }
      return { ok: true, value: density, commands: [`wm density ${density}`] }
    }
    case 'size': {
      const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
      if (text === 'reset') return { ok: true, value: 'reset', commands: ['wm size reset'] }
      const match = /^(\d{2,5})x(\d{2,5})$/.exec(text)
      if (match === null) {
        return { ok: false, error: 'size 需要形如 1080x2400 的字符串，或传 reset 恢复默认' }
      }
      const width = Number(match[1])
      const height = Number(match[2])
      if (width < 100 || height < 100 || width > 10_000 || height > 10_000) {
        return { ok: false, error: 'size 的两个边需要在 100 到 10000 像素之间' }
      }
      return { ok: true, value: `${width}x${height}`, commands: [`wm size ${width}x${height}`] }
    }
    case 'animations': {
      const multiplier = Number(value)
      if (!Number.isFinite(multiplier) || multiplier < 0 || multiplier > 2) {
        return { ok: false, error: 'animations 需要在 0 到 2 之间（1 为正常速度）' }
      }
      return {
        ok: true,
        value: multiplier,
        commands: [
          `settings put global window_animation_scale ${multiplier}`,
          `settings put global transition_animation_scale ${multiplier}`,
          `settings put global animator_duration_scale ${multiplier}`,
        ],
      }
    }
    case 'locale': {
      const tag = typeof value === 'string' ? value.trim() : ''
      if (!/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,4})*$/.test(tag)) {
        return { ok: false, error: `locale 需要形如 zh-CN 或 en-US 的语言标签（收到 ${String(value)}）` }
      }
      return { ok: true, value: tag, commands: [`setprop persist.sys.locale ${tag}`], note: '部分设备需要重启生效' }
    }
    case 'stayAwake': {
      const awake = value === true || value === 1 || value === 'true' || value === '1'
      const asleep = value === false || value === 0 || value === 'false' || value === '0'
      if (!awake && !asleep) return { ok: false, error: 'stayAwake 需要布尔值 true 或 false' }
      return {
        ok: true,
        value: awake,
        commands: [`settings put global stay_on_while_plugged_in ${awake ? 7 : 0}`],
      }
    }
    case 'rotation': {
      if (value === 'auto') return { ok: true, value: 'auto', commands: ['settings put system accelerometer_rotation 1'] }
      const index = Number(value)
      if (!Number.isInteger(index) || index < 0 || index > 3) {
        return { ok: false, error: 'rotation 需要 auto 或 0、1、2、3（分别对应 0°、90°、180°、270°）' }
      }
      return {
        ok: true,
        value: index,
        commands: ['settings put system accelerometer_rotation 0', `settings put system user_rotation ${index}`],
      }
    }
    default:
      return {
        ok: false,
        error: `未知设置项 ${key || '（空）'}。可用：nightMode、fontScale、density、size、animations、locale、stayAwake、rotation`,
      }
  }
}

/**
 * Read a request body as JSON.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {number} [limit] - byte ceiling.
 * @returns {Promise<object>} the parsed body, or `{}`.
 */
async function readJsonBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  const value = JSON.parse(text)
  return value !== null && typeof value === 'object' ? value : {}
}

export function apply(ctx, config) {
  const webServer = ctx.get('webServer')
  const tools = ctx.get('tools')

  /**
   * One stream per serial. Keyed by device rather than by panel, because the
   * agent and the panel must share one encoder — two `screenrecord` processes on
   * one phone would fight over the display.
   * @type {Map<string, DeviceStream>}
   */
  const streams = new Map()

  /**
   * The last serial the panel or a tool used, so the panel can reconnect to the
   * same device without asking adb which one it meant.
   */
  let activeSerial = ''

  /**
   * Manual adb mDNS scan. It owns no timer: `mdns.scan` reads `adb mdns services`
   * once when the panel's "重新扫描设备" action asks it to.
   */
  const mdns = new MdnsAutoConnector({
    ...(config?.mdns !== null && typeof config?.mdns === 'object' ? config.mdns : {}),
    run: runAdb,
    logger: { info: logInfo, warn: logWarn },
  })

  /**
   * One logcat collector per serial: a single long-lived `adb logcat` feeds a
   * ring buffer the panel polls. Keyed by serial, like the streams.
   */
  const logCollectors = new Map()

  /**
   * Active screen recordings, keyed by serial: the device-side path and start
   * time, so `record.stop` can pull exactly the file it started.
   * @type {Map<string, {path: string, startedAt: number}>}
   */
  const recordings = new Map()

  const logger = { info: logInfo, warn: logWarn }

  /**
   * Release a session held under another adb serial of the same phone.
   *
   * A phone attached by cable *and* reachable over Wi-Fi has two adb serials, and
   * the pane switches between them. Keeping one stream per serial meant two
   * `screenrecord` encoders on one phone, which the device does not allow: each
   * killed the other and both restarted in a loop, which the panel saw as a stream
   * that would not decode. The phone's own serial number decides whether two adb
   * serials are the same device.
   * @param {string} serial - the serial about to be used.
   * @returns {Promise<void>} resolves once any twin is released.
   */
  /**
   * Serialises `streamFor`, so two transports of one phone cannot race each other
   * into a session that one of them immediately disposes.
   */
  let streamForQueue = Promise.resolve()

  async function retireTransportTwins(serial) {
    const others = [...streams.keys()].filter((key) => key !== serial)
    if (others.length === 0) return
    const identity = await deviceIdentity(serial)
    if (identity === '') return
    for (const key of others) {
      if ((await deviceIdentity(key)) !== identity) continue
      // Re-read after the await: another caller may have replaced the session in the
      // meantime, and disposing that one would kill a stream it just created.
      const twin = streams.get(key)
      if (twin === undefined) continue
      if (streams.get(key) !== twin) continue
      streams.delete(key)
      twin.dispose('切换传输')
      logInfo(`已释放同一台设备的另一条传输（${key}）`)
    }
  }

  /**
   * @param {string} serial - the device.
   * @returns {DeviceStream} its stream, created on first use.
   */
  function streamFor(serial) {
    const run = async () => {
      await retireTransportTwins(serial)
      return openStream(serial)
    }
    const result = streamForQueue.then(run, run)
    streamForQueue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /**
   * The get-or-create half of {@link streamFor}.
   * @param {string} serial - the device.
   * @returns {DeviceStream} its session.
   */
  function openStream(serial) {
    let stream = streams.get(serial)
    // A disposed session is a corpse: attaching to it would never produce a
    // picture, so it is replaced rather than reused.
    if (stream !== undefined && stream.disposed) {
      streams.delete(serial)
      stream = undefined
    }
    if (stream === undefined) {
      stream = new DeviceStream({ serial, logger })
      streams.set(serial, stream)
    }
    activeSerial = serial
    return stream
  }

  /** Stop every encoder; used on unload. */
  function stopAll(reason) {
    for (const stream of streams.values()) stream.dispose(reason)
    streams.clear()
  }

  // ---------------------------------------------------------------- panel API

  /**
   * The device a *panel* input command targets.
   *
   * Taps used to run `resolveTarget` first, which lists devices and probes each
   * one: ~106 ms of adb spawns before the touch was even sent, on every tap. Once
   * a stream to a device exists the serial has already been validated, so input
   * trusts it and goes straight to the channel. Anything else still resolves
   * properly, so an input naming an unknown device still fails with advice.
   * @param {unknown} requested - the serial the panel sent.
   * @returns {Promise<string>} the serial to drive.
   */
  async function inputTarget(requested) {
    const serial = typeof requested === 'string' ? requested.trim() : ''
    if (serial !== '' && (streams.has(serial) || serial === activeSerial)) return serial
    const target = await resolveTarget(serial !== '' ? serial : undefined)
    return target.serial
  }

  /**
   * Check that a serial names a device adb can actually command.
   *
   * A stream is started lazily on attach, and an unknown serial would therefore
   * spawn a doomed `screenrecord` that exits immediately and retries — a storm
   * that costs the device's encoder and tells the user nothing. Both transports
   * validate here first, so a bad serial is answered, not retried.
   * @param {string} serial - the serial a client asked for.
   * @returns {Promise<{ok: boolean, error?: string}>} whether it is usable.
   */
  async function checkSerial(serial) {
    try {
      const { devices } = await listDevices()
      const device = devices.find((entry) => entry.serial === serial)
      if (device === undefined) {
        return { ok: false, error: `没有找到设备 ${serial}，请刷新设备列表。` }
      }
      if (!device.online) {
        return {
          ok: false,
          error:
            device.state === 'unauthorized'
              ? `设备 ${serial} 尚未授权：请在手机上接受「允许 USB 调试」提示。`
              : `设备 ${serial} 状态为 ${device.state}，无法串流。`,
        }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) }
    }
  }

  /**
   * The URL a client can dial to reach this host, or `''` when it is unknown.
   * @returns {string} e.g. `http://127.0.0.1:57404`.
   */
  function hostOrigin() {
    try {
      return webServer?.getOrigin?.() ?? ''
    } catch {
      return ''
    }
  }

  /**
   * The serial a panel command names, falling back to the device the pane last
   * used. The panel normally names its device; the fallback covers a panel that
   * reconnected before it re-read the state.
   * @param {unknown} requested - the serial the panel sent, if any.
   * @returns {string} the serial, or `''` when nothing is known.
   */
  function panelSerial(requested) {
    const serial = typeof requested === 'string' ? requested.trim() : ''
    return serial !== '' ? serial : activeSerial
  }

  // --------------------------------------------------------- logcat collector

  /**
   * Append one raw logcat line to a collector's ring buffer.
   * @param {object} collector - the per-serial collector.
   * @param {string} line - one line without its terminating newline.
   */
  function pushLogEntry(collector, line) {
    if (line.trim() === '') return
    collector.seq += 1
    const entry = parseLogcatLine(line)
    entry.i = collector.seq
    collector.entries.push(entry)
    while (collector.entries.length > LOG_RING_MAX) collector.entries.shift()
  }

  /**
   * Split whatever has arrived so far into complete lines.
   * @param {object} collector - the per-serial collector.
   */
  function drainLogBuffer(collector) {
    for (;;) {
      const newline = collector.partial.indexOf('\n')
      if (newline === -1) break
      const line = collector.partial.slice(0, newline).replace(/\r$/, '')
      collector.partial = collector.partial.slice(newline + 1)
      pushLogEntry(collector, line)
    }
    // An unterminated line that never ends must not grow the buffer forever.
    if (collector.partial.length > 64 * 1024) collector.partial = ''
  }

  /**
   * Spawn the long-lived `adb logcat` for one collector and wire its output in.
   * @param {object} collector - the per-serial collector, kept across restarts.
   * @returns {Promise<{ok: boolean, error?: string}>} whether the spawn started.
   */
  async function spawnLogCollector(collector) {
    const child = spawn(
      adb().path,
      ['-s', collector.serial, 'logcat', '-v', 'epoch', '-b', 'main', '-b', 'system', '-b', 'crash'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    collector.child = child
    collector.dead = false
    collector.error = ''
    collector.partial = ''
    const decoder = new StringDecoder('utf8')
    child.stdout?.on('data', (chunk) => {
      collector.partial += decoder.write(chunk)
      drainLogBuffer(collector)
    })
    // Drained, not stored: a full stderr pipe would stall logcat itself.
    child.stderr?.on('data', () => {})
    child.on('error', (error) => {
      collector.error = String(error && error.message ? error.message : error)
      if (collector.child === child) {
        collector.child = null
        collector.dead = true
      }
    })
    child.on('close', () => {
      const tail = decoder.end()
      if (tail !== '') collector.partial += tail
      if (collector.partial !== '') {
        pushLogEntry(collector, collector.partial.replace(/\r$/, ''))
        collector.partial = ''
      }
      if (collector.child === child) {
        collector.child = null
        // Marked dead rather than removed: the ring and the sequence survive, so a
        // restart continues the numbering and never replays the old lines.
        collector.dead = true
      }
    })
    // Resolve only once the process really started, so `log.start` can report a
    // spawn failure (no adb, a bad binary) instead of pretending it worked.
    const verdict = await new Promise((resolve) => {
      const onSpawn = () => {
        child.off('error', onError)
        resolve({ ok: true })
      }
      const onError = (error) => {
        child.off('spawn', onSpawn)
        resolve({ ok: false, error: String(error && error.message ? error.message : error) })
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
    })
    // A `log.stop` may have landed while the child was starting. That collector is
    // no longer the one in the map, so the fresh child must not be left running.
    if (verdict.ok && logCollectors.get(collector.serial) !== collector) {
      collector.dead = true
      collector.child = null
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      return { ok: false, error: '采集器已停止' }
    }
    return verdict
  }

  /**
   * Get a live collector, spawning (or restarting) its child when needed.
   * @param {string} serial - the device.
   * @returns {Promise<{ok: boolean, collector?: object, error?: string}>} the collector.
   */
  async function ensureLogCollector(serial) {
    let collector = logCollectors.get(serial)
    if (collector !== undefined && collector.dead === false && collector.child !== null) {
      return { ok: true, collector }
    }
    if (collector === undefined) {
      collector = { serial, child: null, entries: [], seq: 0, partial: '', dead: true, error: '', starting: null }
      logCollectors.set(serial, collector)
    }
    if (collector.starting !== null) {
      const verdict = await collector.starting
      return verdict.ok ? { ok: true, collector } : { ok: false, collector, error: verdict.error }
    }
    const attempt = (async () => {
      try {
        return await spawnLogCollector(collector)
      } catch (error) {
        // `adb()` throws when no adb is installed; that must be an answer, not a
        // rejection with no context.
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    })()
    collector.starting = attempt
    try {
      const verdict = await attempt
      if (!verdict.ok) {
        collector.dead = true
        collector.error = String(verdict.error ?? '无法启动 logcat')
        return { ok: false, collector, error: collector.error }
      }
      return { ok: true, collector }
    } finally {
      if (collector.starting === attempt) collector.starting = null
    }
  }

  /**
   * Kill a collector's child. The ring is dropped by the caller.
   * @param {object} collector - the collector to stop.
   */
  function killLogCollector(collector) {
    collector.dead = true
    const child = collector.child
    collector.child = null
    if (child === null) return
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }

  /** Kill every logcat collector; used on unload. */
  function stopLogCollectors() {
    for (const collector of logCollectors.values()) killLogCollector(collector)
    logCollectors.clear()
  }

  /**
   * Whether one entry passes a tail's filters.
   * @param {object} entry - a ring entry.
   * @param {number} minSeverity - lowest severity to keep.
   * @param {string} needle - lower-case substring matched against tag and text.
   * @returns {boolean} whether the entry is included.
   */
  function matchesLogFilter(entry, minSeverity, needle) {
    if (needle !== '' && !entry.text.toLowerCase().includes(needle) && !entry.tag.toLowerCase().includes(needle)) {
      return false
    }
    // Separator lines have no severity; the drawer wants them in every view.
    if (entry.level === '-') return true
    const severity = LOG_SEVERITY[entry.level]
    return severity === undefined || severity >= minSeverity
  }

  /**
   * The panel's request handlers, keyed by `method`.
   * @type {Map<string, (params: object) => Promise<object>|object>}
   */
  const handlers = new Map()

  // Explicit, single-shot mDNS scan: discover newly advertised wireless-debugging
  // ports, auto-connect them, then report what came online. Nothing calls this in
  // the background.
  handlers.set('mdns.scan', () => mdns.scan())

  handlers.set('state', async (params) => {
    const { devices, adb: adbProbe } = await listDevices()
    const online = devices.filter((device) => device.online)
    // Pick what the panel should show. The panel's own selection wins: with the
    // cable plugged in, one phone appears twice (USB and Wi-Fi), so "the only
    // online device" is not a thing any more and the pane has to say which one it
    // means. Then the host's last active device, then the only online one. Never a
    // guess between two devices — the user chooses.
    const requested = typeof params?.serial === 'string' ? params.serial : ''
    const preferred =
      online.find((device) => device.serial === requested) ??
      online.find((device) => device.serial === activeSerial) ??
      (online.length === 1 ? online[0] : undefined)
    return {
      ok: true,
      adb: adbProbe,
      devices,
      avds: listAvds(),
      // The panel may be served from a non-HTTP document (Desktop uses the
      // `dsh-app://` scheme), where `window.location` carries no host that a
      // socket can dial. The listener's own origin is the only address that is
      // true in both the Web and Desktop carriers.
      origin: hostOrigin(),
      // Which touch path this device is on: the device-side injector (sub-ms) or
      // the `input` fallback (~33 ms per event).
      touch: preferred === undefined ? null : { fast: hasFastTouch(preferred.serial), injector: injectorFor(preferred.serial).snapshot() },
      /** Whether this device's panel is currently dimmed by the pane. */
      dim: preferred === undefined ? false : dimmed.has(preferred.serial),
      // Every dimmed device, so a pane showing a different serial than the host
      // picked still knows its own state.
      dimSerials: [...dimmed.keys()],
      // The device's own resolution caps how sharp the stream can usefully get.
      nativeWidth:
        preferred === undefined ? 0 : ((await displaySize(preferred.serial).catch(() => undefined))?.width ?? 0),
      activeSerial: preferred?.serial ?? '',
      stream: preferred === undefined ? null : (streams.get(preferred.serial)?.snapshot() ?? null),
    }
  })

  handlers.set('stream.start', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    const stream = await streamFor(target.serial)
    stream.configure({
      width: typeof params.width === 'number' ? params.width : undefined,
      bitRate: typeof params.bitRate === 'number' ? params.bitRate : undefined,
    })
    // A session stopped by the idle timeout stays in the map; `start()` alone would
    // return immediately and the handler would report success while nothing streamed.
    stream.revive()
    await stream.start(stream.startOptions ?? {})
    return { ok: true, serial: target.serial, snapshot: stream.snapshot() }
  })

  handlers.set('stream.pause', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    const stream = streams.get(target.serial)
    if (stream === undefined) return { ok: true, serial: target.serial, paused: false, note: '没有活跃的串流' }
    stream.pauseStreaming()
    return { ok: true, serial: target.serial, paused: true }
  })

  handlers.set('stream.resume', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    const stream = streams.get(target.serial)
    if (stream === undefined) return { ok: true, serial: target.serial, paused: false, note: '没有活跃的串流' }
    stream.resumeStreaming()
    stream.requestKeyframe(true)
    return { ok: true, serial: target.serial, paused: false, running: stream.snapshot().running }
  })

  handlers.set('stream.stop', async (params) => {
    const serial = typeof params.serial === 'string' && params.serial !== '' ? params.serial : activeSerial
    streams.get(serial)?.stop('面板关闭')
    return { ok: true, serial }
  })

  // ------------------------------------------------------------- dark screen
  //
  // Using the device from the computer while its own screen stays dark.
  //
  // There is no unrooted way to power the panel down and keep composing: turning
  // the display off (`KEYCODE_SLEEP`) engages the keyguard, and the stream then
  // shows the lock-screen clock instead of the app. Brightness is a different
  // matter — it only drives the panel's backlight, not composition, so a capture
  // taken at brightness 0 is byte-identical in content to one taken at full
  // brightness (measured YAVG 226.55 against 226.54 on the same frame). Setting
  // brightness to 0 therefore leaves the phone looking off while the stream and
  // input keep working.
  //
  // The previous settings are saved so the screen can be handed back, and the
  // plugin restores them on unload — a phone left at brightness 0 with no visible
  // UI would be a bad thing to walk away from.

  /** Per-device saved brightness settings, so `dim` is reversible. */
  const dimmed = new Map()

  /** Read one device's display settings that `dim` touches. */
  async function readDisplaySettings(serial) {
    const read = (command) => deviceText(serial, command).catch(() => '')
    const [brightness, mode, stayOn] = await Promise.all([
      read('settings get system screen_brightness'),
      read('settings get system screen_brightness_mode'),
      read('settings get global stay_on_while_plugged_in'),
    ])
    return {
      brightness: Number(brightness) || 0,
      mode: brightness === '' ? -1 : Number(mode),
      stayOn: stayOn === '' ? '' : Number(stayOn),
    }
  }

  // --------------------------------------------------------------- wireless
  //
  // USB ties the phone to one cable, so the pane can hand adb over to the LAN:
  // `adb tcpip` restarts adbd listening on a port, then the host connects to the
  // device's Wi-Fi address. Measured on the same phone, the pipeline is unchanged
  // (110 fps either way); a persistent-shell round trip goes from 3.6 ms to
  // 10.6 ms, which is the price of the radio.

  /**
   * The phone's IPv4 address on Wi-Fi, or `''` when it is not on a network.
   * @param {string} serial - the device.
   * @returns {Promise<string>} the address.
   */
  async function wirelessIp(serial) {
    const direct = /inet (\d+\.\d+\.\d+\.\d+)/.exec(await deviceText(serial, 'ip -4 addr show wlan0').catch(() => ''))
    if (direct !== null) return direct[1]
    // Behind a VPN or a vendor network stack `wlan0` is not the egress interface,
    // so ask the routing table what address traffic would actually use.
    const routed = /src (\d+\.\d+\.\d+\.\d+)/.exec(await deviceText(serial, 'ip route get 1.1.1.1').catch(() => ''))
    if (routed !== null) return routed[1]
    const property = (await deviceText(serial, 'getprop dhcp.wlan0.ipaddress').catch(() => '')).trim()
    return /^\d+\.\d+\.\d+\.\d+$/.test(property) ? property : ''
  }

  /**
   * Wait for a serial to become an online device.
   * @param {string} serial - the adb serial.
   * @param {number} timeoutMs - how long to keep trying.
   * @returns {Promise<object|undefined>} the device entry, or undefined.
   */
  async function waitForDevice(serial, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const { devices } = await listDevices()
      const found = devices.find((device) => device.serial === serial)
      if (found !== undefined && found.online) return found
      if (Date.now() >= deadline) return undefined
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }

  /**
   * Run `adb connect`, and when the failure is a stale adb server rather than a
   * wrong address, restart the server and retry exactly once.
   *
   * This exact situation — `adb connect` answering "no route to host", "failed to
   * connect" or "connection refused" while the phone is actually reachable — used
   * to need a manual `adb kill-server` because the adb server held a dead
   * transport. A restart costs both transports, which are re-established by the
   * retry, so doing it automatically is safe; doing it in a loop is not, hence the
   * single retry.
   * @param {string} host - `address:port` to connect to.
   * @returns {Promise<{output: string, recovered: boolean}>} the final output.
   */
  async function connectTransport(host) {
    const first = await runAdb(['connect', host], { timeoutMs: 20_000 })
    const firstOutput = `${first.stdout}${first.stderr}`.trim()
    if (!/no route to host|failed to connect|connection refused/i.test(firstOutput)) {
      return { output: firstOutput, recovered: false }
    }
    logInfo(`adb connect ${host} 失败（${firstOutput || '无输出'}），重启 adb server 后重试`)
    await runAdb(['kill-server'], { timeoutMs: 20_000 }).catch(() => {})
    // Let the old server tear down before starting a new one; starting immediately
    // can race the old process's socket cleanup.
    await new Promise((resolve) => setTimeout(resolve, 300))
    await runAdb(['start-server'], { timeoutMs: 30_000 }).catch(() => {})
    const retry = await runAdb(['connect', host], { timeoutMs: 20_000 })
    const retryOutput = `${retry.stdout}${retry.stderr}`.trim()
    logInfo(`adb server 重启后重试 adb connect ${host}：${retryOutput || '无输出'}`)
    return { output: retryOutput, recovered: true }
  }

  handlers.set('wireless.enable', async (params) => {
    const target = await resolveTarget(params.serial)
    if (kindOf(target.serial) === 'network') {
      return { ok: true, serial: target.serial, already: true }
    }
    const ip = await wirelessIp(target.serial)
    if (ip === '') {
      return { ok: false, error: '手机没有 Wi-Fi 地址：请先让手机连上和电脑相同的 Wi-Fi，再试一次' }
    }
    const port = Number(params.port) > 0 ? Math.trunc(Number(params.port)) : 5555
    await adbOrThrow(['tcpip', String(port)], { serial: target.serial, timeoutMs: 20_000 })
    // adbd restarts to listen on TCP; the USB transport drops at that moment.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const serial = `${ip}:${port}`
    // A connect that fails while adbd is still coming up gets the server-restart
    // recovery; see `connectTransport`.
    const { output } = await connectTransport(serial)
    // adbd may still be coming up, and `adb connect` answers "already connected"
    // when its bookkeeping already has the serial even though the transport is not
    // ready yet — so wait for it to actually answer instead of sampling once.
    const online = await waitForDevice(serial, 8000)
    if (online === undefined) {
      return {
        ok: false,
        error: `adb connect ${serial} 未成功（${output || '无输出'}）。确认手机与电脑在同一局域网，且没有被 AP 隔离。`,
      }
    }
    logInfo(`已切换到无线连接 ${serial}`)
    return { ok: true, serial, ip, port }
  })

  handlers.set('wireless.disable', async (params) => {
    const target = await resolveTarget(params.serial)
    if (kindOf(target.serial) !== 'network') return { ok: true, serial: target.serial, already: true }
    // "Switch back to USB" is an explicit disconnect. The phone may keep
    // advertising its TLS port for a moment; a later manual scan must not undo this.
    mdns.suppress(target.serial)
    // `adb usb` makes adbd serve USB again; it also drops the TCP connection this
    // command is running over, so a failure here is expected and harmless.
    await runAdb(['usb'], { serial: target.serial, timeoutMs: 15_000 }).catch(() => {})
    await runAdb(['disconnect', target.serial]).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const { devices } = await listDevices()
    const usb = devices.find((device) => device.kind !== 'network' && device.online)
    logInfo('已切回 USB 连接')
    return { ok: true, serial: usb?.serial ?? '' }
  })

  handlers.set('wireless.connect', async (params) => {
    const host = typeof params.host === 'string' ? params.host.trim() : ''
    if (host === '') return { ok: false, error: '需要 host（例如 192.168.1.20:5555）' }
    const { output, recovered } = await connectTransport(host)
    // After a server restart the transports are re-established asynchronously, so
    // a recovered connection gets a moment to answer instead of one sample.
    if (recovered) await waitForDevice(host, 5000)
    const { devices } = await listDevices()
    const online = devices.find((device) => device.serial === host && device.online)
    if (online === undefined) return { ok: false, error: `连接失败：${output || '无输出'}` }
    return { ok: true, serial: host }
  })

  // ------------------------------------------------------------------- link
  //
  // How the device is actually reachable. Over USB this is a formality; over Wi-Fi
  // it is the number that explains the experience. Measured on the test phone over
  // a 5 GHz link at RSSI -67 dBm: the phone reported a 35% transmit retry rate and
  // 14 Mbps of downlink, and one touch round trip in twenty took 359 ms against a
  // 14 ms median. A median alone hides exactly what the hand notices.

  handlers.set('link.probe', async (params) => {
    const serial = await inputTarget(params.serial)
    // The injector echoes on demand, which measures the same path a touch takes
    // without spawning anything on the host or the device.
    const injector = injectorFor(serial)
    if (injector.available) {
      const startedAt = Date.now()
      const answered = await injector.ping()
      if (answered) return { ok: true, serial, rtt: Date.now() - startedAt, via: 'injector' }
    }
    const startedAt = Date.now()
    const probe = await runAdb(['shell', 'true'], { serial, timeoutMs: 8000 })
    if (probe.code !== 0) return { ok: false, error: '设备没有响应' }
    return { ok: true, serial, rtt: Date.now() - startedAt, via: 'adb' }
  })

  handlers.set('screen.dim', async (params) => {
    const serial = await inputTarget(params.serial)
    const dim = params.dim !== false
    if (dim) {
      if (dimmed.has(serial)) return { ok: true, serial, dim: true, already: true }
      const saved = await readDisplaySettings(serial)
      dimmed.set(serial, saved)
      // Adaptive brightness would immediately undo the setting; USB power keeps the
      // device awake so the keyguard never engages.
      await adbOrThrow(['shell', 'settings put system screen_brightness_mode 0'], { serial })
      await adbOrThrow(['shell', 'settings put system screen_brightness 0'], { serial })
      await adbOrThrow(['shell', 'svc power stayon true'], { serial })
      logInfo(`面板已调到最暗（${serial}），画面与输入照常`)
      return { ok: true, serial, dim: true, saved }
    }
    const saved = dimmed.get(serial)
    if (saved === undefined) return { ok: true, serial, dim: false, already: true }
    // The record is kept until every write has succeeded: deleting it first meant a
    // failed restore (adb hiccup, cable pulled) left the phone at zero brightness
    // with nothing left to restore from, not even on unload.
    if (saved.mode >= 0) {
      await adbOrThrow(['shell', `settings put system screen_brightness_mode ${saved.mode}`], { serial })
    }
    await adbOrThrow(['shell', `settings put system screen_brightness ${saved.brightness}`], { serial })
    if (saved.stayOn !== '') {
      await adbOrThrow(['shell', `settings put global stay_on_while_plugged_in ${saved.stayOn}`], { serial })
    }
    dimmed.delete(serial)
    logInfo(`面板亮度已恢复（${serial}）`)
    return { ok: true, serial, dim: false }
  })

  handlers.set('stream.width', async (params) => {
    const serial = typeof params.serial === 'string' && params.serial !== '' ? params.serial : activeSerial
    const stream = streams.get(serial)
    const width = Number(params.width)
    if (stream === undefined) return { ok: false, error: '该设备没有在串流' }
    if (!Number.isFinite(width) || width < 240) return { ok: false, error: 'width 需要是一个合理的像素宽度' }
    // The encoder is restarted, so this is not free: it costs one keyframe and a
    // brief stall, which is why the panel only sends it when the target changes
    // materially.
    stream.configure({ width })
    const requested = stream.requestKeyframe()
    return { ok: true, serial, width: Math.round(width), restarted: requested }
  })

  handlers.set('stream.keyframe', async (params) => {
    const serial = typeof params.serial === 'string' && params.serial !== '' ? params.serial : activeSerial
    const stream = streams.get(serial)
    return { ok: true, requested: stream === undefined ? false : stream.requestKeyframe() }
  })

  handlers.set('screen.size', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    return { ok: true, serial: target.serial, size: await screenSize(target.serial) }
  })

  handlers.set('input.tap', async (params) => {
    const serial = await inputTarget(params.serial)
    // Coordinates arrive as fractions of the panel's picture so the client never
    // has to know the device's pixel size; the conversion happens here, once.
    const size = await screenSize(serial)
    const x = Number(params.x)
    const y = Number(params.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('tap 需要数值坐标 x、y')
    const px = Math.round(x * size.width)
    const py = Math.round(y * size.height)
    await tapFast(serial, px, py, logger)
    return { ok: true, serial, x: px, y: py }
  })

  handlers.set('input.swipe', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    const x1 = Number(params.fromX ?? 0.5)
    const y1 = Number(params.fromY ?? 0.5)
    const x2 = Number(params.toX ?? 0.5)
    const y2 = Number(params.toY ?? 0.5)
    const duration = (Number.isFinite(Number(params.duration)) ? Number(params.duration) : 0.3) * 1000
    await swipeFast(serial, x1 * size.width, y1 * size.height, x2 * size.width, y2 * size.height, duration, logger)
    return { ok: true, serial }
  })

  handlers.set('input.scroll', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    const direction = String(params.direction ?? 'down')
    const amount = Number(params.amount ?? 0.6)
    await scrollFast(serial, direction === 'up' ? 'up' : 'down', Number.isFinite(amount) ? amount : 0.6, size, logger)
    return { ok: true, serial }
  })

  handlers.set('input.key', async (params) => {
    const serial = await inputTarget(params.serial)
    const key = String(params.key ?? '')
    if (key === '') throw new Error('key 需要一个按键名，如 back、home、power')
    await keyFast(serial, key, logger)
    return { ok: true, serial, key }
  })

  handlers.set('input.text', async (params) => {
    const serial = await inputTarget(params.serial)
    // Validated by the shared preparation, so an unsupported payload is refused
    // before anything reaches the shell.
    await textFast(serial, String(params.text ?? ''), logger)
    return { ok: true, serial }
  })

  // ----------------------------------------------------------- live dragging
  //
  // A drag has to reach the device while the mouse is still down, or the picture
  // only moves after release. These three methods stream the gesture as
  // incremental touch events; see `input-channel` for why that costs a
  // device-side JVM per event.

  handlers.set('input.drag.start', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    await dragStart(serial, size, Number(params.x), Number(params.y), logger)
    return { ok: true, serial }
  })

  /**
   * Normalize a two-pointer payload into `[[x, y], [x, y]]` fractions.
   * @param {object} params - `{x1, y1, x2, y2}`.
   * @returns {Array<[number, number]>} the points.
   */
  function pinchPoints(params) {
    const points = [
      [Number(params.x1), Number(params.y1)],
      [Number(params.x2), Number(params.y2)],
    ]
    for (const [x, y] of points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('双指坐标必须是数字')
    }
    return points
  }

  handlers.set('input.pinch.start', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    await pinchStart(serial, size, pinchPoints(params), logger)
    return { ok: true, serial }
  })

  handlers.set('input.pinch.move', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    await pinchMove(serial, size, pinchPoints(params), logger)
    return { ok: true, serial }
  })

  handlers.set('input.pinch.end', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    await pinchEnd(serial, size, pinchPoints(params), logger)
    return { ok: true, serial }
  })

  handlers.set('input.drag.move', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    await dragMove(serial, size, Number(params.x), Number(params.y), logger)
    return { ok: true, serial }
  })

  handlers.set('input.drag.end', async (params) => {
    const serial = await inputTarget(params.serial)
    const size = await screenSize(serial)
    // A release with no recorded session still sends UP: a stray UP is ignored by
    // the framework, whereas a missing one leaves the device pressed.
    await dragEnd(serial, size, Number(params.x), Number(params.y), logger, false)
    return { ok: true, serial }
  })

  handlers.set('tree', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    const { nodes } = await readUiTree(target.serial)
    return { ok: true, serial: target.serial, nodes }
  })

  handlers.set('screenshot', async (params) => {
    const target = await resolveTarget(typeof params.serial === 'string' ? params.serial : undefined)
    const png = await screenshotPng(target.serial)
    return { ok: true, serial: target.serial, size: pngSize(png), dataUrl: `data:image/png;base64,${png.toString('base64')}` }
  })

  handlers.set('avd.list', () => ({ ok: true, avds: listAvds() }))

  // --------------------------------------------------------------- log drawer
  //
  // The panel's log drawer polls `log.tail` rather than receiving a push per line.
  // One `adb logcat` per device runs while the drawer is open; the ring keeps the
  // newest 2000 entries, so a panel that polls slowly still sees the end of the
  // log instead of a growing backlog.

  handlers.set('log.start', async (params) => {
    const serial = panelSerial(params.serial)
    if (serial === '') return { ok: false, error: '需要 serial：请先选择设备' }
    const ensured = await ensureLogCollector(serial)
    if (!ensured.ok) return { ok: false, serial, error: `无法启动 logcat：${ensured.error}` }
    return { ok: true, serial, cursor: ensured.collector.seq }
  })

  handlers.set('log.tail', async (params) => {
    const serial = panelSerial(params.serial)
    if (serial === '') return { ok: false, error: '需要 serial：请先选择设备' }
    const ensured = await ensureLogCollector(serial)
    if (!ensured.ok) return { ok: false, serial, error: `无法启动 logcat：${ensured.error}` }
    const collector = ensured.collector
    const parsedCursor = Number(params.cursor)
    const cursor = Number.isFinite(parsedCursor) ? Math.max(0, Math.trunc(parsedCursor)) : 0
    const level = typeof params.minLevel === 'string' ? params.minLevel.trim().toUpperCase().slice(0, 1) : ''
    const minSeverity = LOG_SEVERITY[level] ?? 0
    const needle = typeof params.package === 'string' ? params.package.trim().toLowerCase() : ''
    const parsedLimit = Number(params.limit)
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(500, Math.max(1, Math.trunc(parsedLimit))) : 200
    const matched = collector.entries.filter((entry) => entry.i > cursor && matchesLogFilter(entry, minSeverity, needle))
    const dropped = Math.max(0, matched.length - limit)
    // The cursor goes to the newest sequence number even when a filter or the cap
    // hid entries: the next poll continues from now instead of re-scanning lines
    // the caller already decided not to see.
    return { ok: true, serial, cursor: collector.seq, lines: dropped === 0 ? matched : matched.slice(dropped), dropped }
  })

  handlers.set('log.stop', (params) => {
    const serial = panelSerial(params.serial)
    const collector = serial === '' ? undefined : logCollectors.get(serial)
    if (collector !== undefined) {
      logCollectors.delete(serial)
      killLogCollector(collector)
    }
    return { ok: true }
  })

  // ------------------------------------------------------------------ settings
  //
  // The panel's settings menu reads and writes the keys that visibly change the
  // device. Every read is a real adb call and a failure is reported as one: a menu
  // that shows a plausible default it never read is worse than one that says it
  // could not read the device.

  handlers.set('device.settings', async (params) => {
    const serial = panelSerial(params.serial)
    if (serial === '') return { ok: false, error: '需要 serial：请先选择设备' }
    const [night, fontScaleText, densityText, sizeText, animationText, locale, stayAwakeText, rotationText] =
      await Promise.all([
        deviceText(serial, 'cmd uimode night'),
        deviceText(serial, 'settings get system font_scale'),
        deviceText(serial, 'wm density'),
        deviceText(serial, 'wm size'),
        deviceText(serial, 'settings get global window_animation_scale'),
        deviceText(serial, 'getprop persist.sys.locale'),
        deviceText(serial, 'settings get global stay_on_while_plugged_in'),
        deviceText(serial, 'settings get system accelerometer_rotation'),
      ])
    // `settings get` prints the literal "null" for an unset key; that is a value
    // the device reported, so it becomes 0/'' rather than an error.
    const numeric = (text) => {
      const value = Number(text)
      return Number.isFinite(value) ? value : 0
    }
    // `wm size` and `wm density` list the physical value and, when set, an
    // override; the override is what the device is actually using.
    const densityMatch = /Override density:\s*(\d+)/.exec(densityText) ?? /Physical density:\s*(\d+)/.exec(densityText)
    if (densityMatch === null) throw new Error(`无法解析屏幕密度：${densityText.trim() || '空输出'}`)
    const sizeMatch = /Override size:\s*(\d+)x(\d+)/.exec(sizeText) ?? /Physical size:\s*(\d+)x(\d+)/.exec(sizeText)
    if (sizeMatch === null) throw new Error(`无法解析屏幕分辨率：${sizeText.trim() || '空输出'}`)
    const rotation =
      numeric(rotationText) === 1
        ? 'auto'
        : Math.min(3, Math.max(0, Math.trunc(numeric(await deviceText(serial, 'settings get system user_rotation')))))
    const nightMode = /Night mode:\s*(auto|yes|no)/i.exec(night)?.[1]?.toLowerCase() ?? ''
    return {
      ok: true,
      serial,
      settings: {
        nightMode,
        fontScale: numeric(fontScaleText),
        density: Number(densityMatch[1]),
        size: `${sizeMatch[1]}x${sizeMatch[2]}`,
        animations: numeric(animationText),
        locale: locale.trim(),
        stayAwake: numeric(stayAwakeText) !== 0,
        rotation,
      },
    }
  })

  handlers.set('device.set', async (params) => {
    const key = typeof params.key === 'string' ? params.key : ''
    const plan = planDeviceSetting(key, params.value)
    if (!plan.ok) return { ok: false, key, error: plan.error }
    const serial = panelSerial(params.serial)
    if (serial === '') return { ok: false, key, error: '需要 serial：请先选择设备' }
    // One `shell` per command; `adbOrThrow` means a device that refuses the write
    // answers with its own message instead of a cheerful `ok: true`.
    for (const command of plan.commands) await adbOrThrow(['shell', command], { serial })
    logInfo(`设备设置 ${serial}：${key} = ${String(plan.value)}`)
    return plan.note === undefined
      ? { ok: true, serial, key, value: plan.value }
      : { ok: true, serial, key, value: plan.value, note: plan.note }
  })

  // ------------------------------------------------------------- screen record
  //
  // Recording is a separate `screenrecord` on the device writing an MP4 to
  // /data/local/tmp, started detached so it outlives the adb shell that started
  // it. It is deliberately not the stream's encoder: the stream is H.264 on
  // stdout, while a recording has to be a file that can be pulled and played.

  handlers.set('record.start', async (params) => {
    const serial = panelSerial(params.serial)
    if (serial === '') return { ok: false, error: '需要 serial：请先选择设备' }
    const existing = recordings.get(serial)
    if (existing !== undefined && Date.now() - existing.startedAt < RECORDING_STALE_MS) {
      return { ok: true, serial, already: true, at: existing.startedAt }
    }
    // A leftover older than the device's own 3-minute cap cannot be stopped any
    // more; forgetting it is the only way to make the button usable again.
    if (existing !== undefined) recordings.delete(serial)
    const startedAt = Date.now()
    const path = `/data/local/tmp/dsh-rec-${startedAt}.mp4`
    const result = await runAdb(
      ['shell', `(screenrecord --output-format=h264 --bit-rate 8000000 ${path} >/dev/null 2>&1 &)`],
      { serial, timeoutMs: 20_000 },
    )
    if (result.code !== 0) {
      const message = result.stderr.trim() || result.stdout.toString('utf8').trim() || `退出码 ${result.code}`
      return { ok: false, serial, error: `开始录屏失败：${message}` }
    }
    recordings.set(serial, { path, startedAt })
    // Bounded even when `record.stop` is never called (the panel may close mid-way).
    while (recordings.size > RECORDING_MAX) {
      const oldest = recordings.keys().next().value
      recordings.delete(oldest)
    }
    logInfo(`开始录屏 ${serial} → ${path}`)
    return { ok: true, serial, at: startedAt }
  })

  handlers.set('record.stop', async (params) => {
    const serial = panelSerial(params.serial)
    const active = serial === '' ? undefined : recordings.get(serial)
    if (active === undefined) return { ok: false, serial, error: '没有正在进行的录屏' }
    recordings.delete(serial)
    // SIGINT, not SIGKILL: screenrecord has to flush the MP4 trailer (moov atom),
    // and a killed recorder leaves a file that can be pulled but not played.
    await runAdb(['shell', 'pkill -INT screenrecord'], { serial, timeoutMs: 10_000 }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 700))
    const localPath = join(tmpdir(), `dsh-android-rec-${Date.now()}.mp4`)
    try {
      await adbOrThrow(['pull', active.path, localPath], { serial, timeoutMs: 120_000 })
      await runAdb(['shell', `rm -f ${active.path}`], { serial, timeoutMs: 10_000 }).catch(() => {})
      const bytes = statSync(localPath).size
      const seconds = Math.round((Date.now() - active.startedAt) / 100) / 10
      logInfo(`录屏结束 ${serial}：${localPath}（${Math.round(bytes / 1024)} KB）`)
      return { ok: true, serial, path: localPath, bytes, seconds }
    } catch (error) {
      throw new Error(`拉取录屏失败：${String(error && error.message ? error.message : error)}`)
    }
  })

  ctx.effect(() => {
    if (webServer === undefined) {
      logWarn('缺少 webServer 服务，面板不可用（工具仍然可用）')
      return () => {}
    }
    const disposeInvoke = webServer.register({
      kind: 'exact',
      path: `${ROUTE}/invoke`,
      handler: (req, res) => {
        const answer = (status, value) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(value))
        }
        if (req.method !== 'POST') {
          answer(405, { ok: false, error: '仅支持 POST' })
          return
        }
        readJsonBody(req)
          .then(async (message) => {
            const method = typeof message.method === 'string' ? message.method : ''
            const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
            const handler = handlers.get(method)
            if (handler === undefined) {
              answer(404, { ok: false, error: `未知方法：${method}` })
              return
            }
            const result = await handler(params)
            answer(200, result)
          })
          .catch((error) => {
            const text = String(error && error.message ? error.message : error)
            logWarn(`调用失败：${text}`)
            answer(200, { ok: false, error: text })
          })
      },
    })

    const disposeStream = webServer.registerUpgrade({
      path: STREAM_PATH,
      handler: async (req, socket, head) => {
        const url = new URL(req.url ?? STREAM_PATH, 'http://localhost')
        const requested = url.searchParams.get('serial') ?? activeSerial
        let serial = requested
        if (serial === '') {
          // Connect before the panel has chosen: fall back to the only device.
          try {
            serial = (await resolveTarget(undefined)).serial
          } catch (error) {
            socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
            socket.end(String(error && error.message ? error.message : error))
            return
          }
        }
        // Same guard as the HTTP path: refuse an unknown or unauthorized serial
        // instead of starting an encoder that cannot work.
        const verdict = await checkSerial(serial)
        if (!verdict.ok) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
          socket.end(verdict.error ?? '设备不可用')
          return
        }
        const peer = WebSocketPeer.accept(req, socket, head)
        if (peer === undefined) return
        // The teardown is registered before the awaits below: a peer that goes away
        // while `streamFor` is resolving has already emitted `close`, and a listener
        // added afterwards would never hear it — the subscriber would then keep the
        // encoder alive for the life of the process.
        let detachSubscriber = null
        let abandoned = false
        peer.on('close', () => {
          abandoned = true
          if (detachSubscriber !== null) detachSubscriber()
        })
        // `streamFor` releases a session held under another serial of the same
        // phone first, so switching transport never leaves two encoders running.
        const stream = await streamFor(serial)
        if (abandoned || !peer.alive) {
          detachSubscriber = null
          return
        }
        const width = Number(url.searchParams.get('width'))
        const bitRate = Number(url.searchParams.get('bitRate'))
        stream.configure({
          ...(Number.isFinite(width) && width > 0 ? { width } : {}),
          ...(Number.isFinite(bitRate) && bitRate > 0 ? { bitRate } : {}),
        })
        // The stream fans out to every subscriber; this peer is one of them.
        const subscriber = {
          sendBytes: (bytes) => {
            if (peer.alive) peer.sendBinary(bytes)
          },
          sendJson: (value) => {
            if (peer.alive) peer.sendJson(value)
          },
          close: () => peer.close(1001, 'stream ended'),
        }
        // A peer that vanished during the awaits above must not subscribe at all.
        if (abandoned || !peer.alive) return
        detachSubscriber = stream.attach(subscriber)
        // Warm the size cache, the input shell and the injector: the first tap after
        // the pane opens would otherwise pay for `wm size`, the shell spawn and the
        // injector's start. The reply tells the panel which touch path is live, so it
        // can pick its drag throttling.
        void screenSize(serial).catch(() => {})
        warmChannel(serial, logger)
        void warmInjector(serial, logger).then((fast) => {
          if (peer.alive) peer.sendJson({ type: 'touch', backend: fast ? 'injector' : 'input', serial })
        })
        logInfo(`面板接入串流 ${serial}`)
        peer.on('message', (message) => {
          if (message.type === 'keyframe') stream.requestKeyframe()
          else if (message.type === 'stats') {
            peer.sendJson({ type: 'stats', ...stream.snapshot() })
          } else if (message.type === 'pause') {
            stream.pauseStreaming()
          } else if (message.type === 'resume') {
            stream.resumeStreaming()
            stream.requestKeyframe(true)
          }
        })
        peer.on('close', () => {
          logInfo(`面板断开串流 ${serial}`)
        })
      },
    })

    // ---------------------------------------------------------------- HTTP stream
    //
    // WebSocket is the better transport, but it is not always reachable: the
    // Desktop app serves its documents from the `dsh-app://` scheme, so a page
    // there has no `ws://` host to dial, and only `fetch()` crosses the IPC
    // bridge to this listener. This route is the fallback for exactly that case,
    // and it carries the same bytes with the same framing rules:
    //
    //   [1 byte kind][4 byte big-endian length][payload]
    //   kind 0 = JSON control message, kind 1 = one H.264 access unit
    //
    // A length prefix is used rather than SSE because the payload is binary: SSE
    // would force base64, which costs a third more bytes and a decode per frame.
    const disposeHttpStream = webServer.register({
      kind: 'exact',
      path: `${ROUTE}/stream-http`,
      handler: async (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? activeSerial
        if (serial === '') {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end('没有可用的 Android 设备')
          return
        }
        // Teardown is registered before the awaits: a request that goes away while
        // `checkSerial`/`streamFor` are resolving has already emitted `close`, and a
        // listener attached afterwards would never fire — leaving a subscriber that
        // keeps the encoder running with nobody watching.
        let closed = false
        let detach = null
        const done = () => {
          if (closed) return
          closed = true
          if (detach !== null) detach()
          logInfo(`面板断开串流 ${serial}（HTTP）`)
        }
        req.on('close', done)
        req.on('aborted', done)
        res.on('close', done)
        res.on('error', done)
        // Validate before any header goes out: a doomed stream would otherwise
        // spawn `screenrecord`, fail, and retry for as long as the socket lives.
        const verdict = await checkSerial(serial)
        if (!verdict.ok) {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end(verdict.error ?? '设备不可用')
          return
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          // `no-transform` keeps a compressing proxy from buffering frames, which
          // would turn a live stream into a slideshow.
          'content-encoding': 'identity',
        })
        if (closed || res.destroyed) return
        res.flushHeaders?.()
        /** Frames dropped for backpressure, so the keyframe request fires once. */
        let droppedFrames = 0
        /**
         * Write one framed message.
         * @param {number} kind - 0 for JSON, 1 for an access unit.
         * @param {Buffer} payload - the message body.
         */
        // A reader that stops draining must not grow the host heap: mirror the
        // WebSocket peer, which drops above the same ceiling. Without this the
        // Desktop fallback could buffer every access unit forever.
        const MAX_BUFFERED = 32 * 1024 * 1024
        let waitingForDrain = false
        res.on('drain', () => {
          waitingForDrain = false
        })
        const write = (kind, payload) => {
          if (closed || res.writableEnded || res.destroyed) return
          if (res.writableLength > MAX_BUFFERED) {
            // Dropping is the only bounded choice; the keyframe gate recovers.
            droppedFrames += 1
            if (droppedFrames === 1) stream.requestKeyframe(true)
            return
          }
          const header = Buffer.allocUnsafe(5)
          header[0] = kind
          header.writeUInt32BE(payload.length, 1)
          try {
            if (waitingForDrain === true && kind === 1) {
              droppedFrames += 1
              return
            }
            if (res.write(header) === false || res.write(payload) === false) waitingForDrain = true
          } catch {
            closed = true
          }
        }
        const subscriber = {
          sendBytes: (bytes) => write(1, bytes),
          sendJson: (value) => write(0, Buffer.from(JSON.stringify(value), 'utf8')),
          close: () => {
            if (closed) return
            closed = true
            try {
              res.end()
            } catch {
              /* already gone */
            }
          },
        }
        // `streamFor` releases a session held under another serial of the same
        // phone first, so switching transport never leaves two encoders running.
        const stream = await streamFor(serial)
        const width = Number(url.searchParams.get('width'))
        const bitRate = Number(url.searchParams.get('bitRate'))
        stream.configure({
          ...(Number.isFinite(width) && width > 0 ? { width } : {}),
          ...(Number.isFinite(bitRate) && bitRate > 0 ? { bitRate } : {}),
        })
        // A request that vanished during the awaits above must not subscribe at all.
        if (closed || res.destroyed) return
        detach = stream.attach(subscriber)
        // The HTTP carrier is the Desktop path, where a socket cannot be dialled at
        // all — leaving it without this warm-up meant every touch there took the slow
        // `input` path while the HUD said "回退" with no explanation.
        void screenSize(serial).catch(() => {})
        warmChannel(serial, logger)
        void warmInjector(serial, logger).then((fast) => {
          subscriber.sendJson({ type: 'touch', backend: fast ? 'injector' : 'input', serial })
        })
        logInfo(`面板接入串流 ${serial}（HTTP）`)
      },
    })

    const disposeKeyframe = webServer.register({
      kind: 'exact',
      path: `${ROUTE}/keyframe`,
      handler: (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? activeSerial
        const stream = streams.get(serial)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, requested: stream === undefined ? false : stream.requestKeyframe() }))
      },
    })

    logInfo(`已注册路由 ${ROUTE}/invoke、串流 ${STREAM_PATH}`)
    return () => {
      disposeKeyframe()
      disposeHttpStream()
      disposeStream()
      disposeInvoke()
    }
  })

  // ------------------------------------------------------------------- tools

  ctx.effect(() =>
    registerTools(
      tools,
      {
        streamFor,
        getActiveSerial: () => activeSerial,
        log: { info: logInfo, warn: logWarn },
      },
      {
        toolLoading: config?.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
        ctx,
      },
    ),
  )

  ctx.effect(() => () => {
    // A drag still open at unload would leave the device with a finger down. The
    // lifts have to complete before the channels are closed: a queued UP in a shell
    // that is about to be killed is a finger that never comes up.
    const lifts = []
    for (const [serial, stream] of streams) {
      lifts.push(Promise.resolve(cancelDrag(serial, stream.codedSize ?? { width: 1080, height: 1920 }, logger)).catch(() => {}))
    }
    // Never leave a phone with its panel at zero brightness and no visible UI.
    for (const [serial, saved] of dimmed) {
      void adbOrThrow(['shell', `settings put system screen_brightness ${saved.brightness}`], { serial }).catch(() => {})
      if (saved.mode >= 0) {
        void adbOrThrow(['shell', `settings put system screen_brightness_mode ${saved.mode}`], { serial }).catch(() => {})
      }
    }
    dimmed.clear()
    // The log drawer's collector and any recording are long-running device-side
    // processes; an unload must leave neither behind (a leftover recorder holds the
    // encoder, and a leftover logcat keeps the phone's log buffers busy).
    stopLogCollectors()
    for (const serial of recordings.keys()) {
      void runAdb(['shell', 'pkill -INT screenrecord'], { serial, timeoutMs: 5000 }).catch(() => {})
    }
    recordings.clear()
    stopAll('插件卸载')
    // Input is torn down after the lifts, with a short grace period for the device
    // side to process the UP line it was just handed.
    void Promise.allSettled(lifts)
      .then(() => new Promise((resolve) => setTimeout(resolve, 80)))
      .finally(() => {
        stopInjectors()
        closeChannels()
      })
    logInfo('插件卸载，串流已停止')
  })

  logInfo(`已就绪（方案A：screenrecord H.264 → WebCodecs，路由 ${ROUTE}）`)
}

/** Re-exported so the tests can drive the same pipeline the plugin uses. */
export { DeviceStream }
