/**
 * What devices exist, and which one a call means.
 *
 * `adb devices` is the authority, but it answers a narrower question than the
 * tools need: it lists *authorized* devices, while a user whose phone is in
 * state `unauthorized` (the USB-debugging prompt is still on screen) needs to be
 * told exactly that rather than "no device". So parsing keeps the state of every
 * entry, and the errors name it.
 *
 * The other half is target resolution. A tool may omit a serial — the common
 * case, since a conversation usually has one device — and this module decides
 * which device that means, refusing ambiguity outright. Guessing a device is
 * how a tap meant for an emulator lands on someone's phone.
 *
 * @module dsh-android/devices
 */
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deviceText, runAdb, probeAdb } from './adb.js'

/**
 * @typedef {object} DeviceEntry
 * @property {string} serial - adb serial.
 * @property {string} state - `device`, `unauthorized`, `offline`, …
 * @property {string} kind - `emulator`, `physical`, `network` or `unknown`.
 * @property {string} model - product model when the device answered.
 * @property {string} name - the model, else the serial.
 * @property {string} androidVersion - release when known.
 * @property {number} sdk - API level, 0 when unknown.
 * @property {boolean} online - whether it accepts commands now.
 */

/**
 * Classify a serial.
 * @param {string} serial - adb serial.
 * @returns {string} `emulator`, `network` or `physical`.
 */
export function kindOf(serial) {
  if (/^emulator-\d+$/.test(serial)) return 'emulator'
  if (/^[0-9.]+:\d+$/.test(serial) || /^\[.+\]:\d+$/.test(serial)) return 'network'
  return 'physical'
}

/**
 * Parse `adb devices -l`.
 * @param {string} text - the command's stdout.
 * @returns {Array<{serial: string, state: string, detail: string}>} entries in adb's order.
 */
export function parseDevices(text) {
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('List of devices')) continue
    if (trimmed.startsWith('*')) continue // daemon start-up banners
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    entries.push({ serial: parts[0], state: parts[1], detail: parts.slice(2).join(' ') })
  }
  return entries
}

/**
 * Pull one `key:value` out of an `adb devices -l` detail string.
 * @param {string} detail - the trailing fields.
 * @param {string} key - the key to find.
 * @returns {string} the value, or `''`.
 */
function field(detail, key) {
  const match = new RegExp(`(?:^|\\s)${key}:(\\S+)`).exec(detail)
  return match === null ? '' : match[1].replace(/_/g, ' ')
}

/**
 * Enrich one authorized device with its model and API level.
 *
 * Only devices in state `device` are asked: an `unauthorized` or `offline` one
 * would fail every probe, and the failure would say nothing the state does not
 * already.
 * @param {{serial: string, state: string, detail: string}} entry - from adb.
 * @returns {Promise<DeviceEntry>} the enriched device.
 */
async function describe(entry) {
  const base = {
    serial: entry.serial,
    state: entry.state,
    kind: kindOf(entry.serial),
    model: field(entry.detail, 'model'),
    name: field(entry.detail, 'model'),
    androidVersion: '',
    sdk: 0,
    online: entry.state === 'device',
  }
  if (entry.state !== 'device') {
    if (base.name === '') base.name = entry.serial
    return base
  }
  try {
    // One round trip for everything: three separate `getprop` calls cost three
    // adb handshakes, and a list of devices is refreshed often.
    const stdout = await runAdb(
      ['shell', 'getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.sdk'],
      { serial: entry.serial, timeoutMs: 8000 },
    )
    const [model, release, sdk] = stdout.stdout.toString('utf8').split(/\r?\n/)
    if (model !== undefined && model.trim() !== '') base.model = base.name = model.trim()
    if (release !== undefined) base.androidVersion = release.trim()
    if (sdk !== undefined) {
      const level = Number(sdk.trim())
      if (Number.isFinite(level)) base.sdk = level
    }
  } catch {
    // A device that vanishes mid-probe is worth listing by serial alone.
  }
  if (base.name === '') base.name = entry.serial
  return base
}

/**
 * List every device adb can see, enriched where possible.
 * @returns {Promise<{devices: DeviceEntry[], adb: object}>} the devices and the adb probe.
 */
export async function listDevices() {
  const adbProbe = await probeAdb()
  if (!adbProbe.ok) return { devices: [], adb: adbProbe }
  let text
  try {
    text = (await runAdb(['devices', '-l'], { timeoutMs: 10_000 })).stdout.toString('utf8')
  } catch (error) {
    return { devices: [], adb: { ...adbProbe, ok: false, error: String(error && error.message ? error.message : error) } }
  }
  // An offline *network* entry is not a device waiting for attention: it is a
  // leftover record in the adb server from a connection that failed or went away
  // (a wrong address, a phone that left the LAN). It cannot be authorized, cannot
  // come back on its own, and listing it only makes the menu look broken. Offline
  // USB entries are kept — an unauthorized phone is exactly what that list is for.
  const parsed = parseDevices(text)
  const staleNetwork = staleNetworkEntries(parsed)
  const entries = visibleEntries(parsed)
  // Clean the leftovers out of the adb server as well: otherwise every later
  // `adb devices` keeps reporting them, and they pile up over a session.
  for (const entry of staleNetwork) {
    void runAdb(['disconnect', entry.serial], { timeoutMs: 5000 }).catch(() => {})
  }
  // Probes run concurrently: N devices must not cost N serial round trips.
  const devices = await Promise.all(entries.map((entry) => describe(entry)))
  return { devices, adb: adbProbe }
}

/**
 * Whether an entry is a leftover network connection rather than a device.
 *
 * A network entry that is `offline` cannot be authorized, cannot come back on its
 * own, and is really a record of a connection that failed or went away. Keeping it
 * in the list makes the menu look broken and fills it with addresses nobody can use.
 * @param {{serial: string, state: string}} entry - one `adb devices` line.
 * @returns {boolean} whether it should be treated as stale.
 */
export function isStaleNetworkEntry(entry) {
  return entry.state === 'offline' && kindOf(entry.serial) === 'network'
}

/**
 * The entries worth showing: everything except stale network connections.
 * @param {Array<{serial: string, state: string}>} entries - parsed `adb devices`.
 * @returns {Array<object>} the entries to keep.
 */
export function visibleEntries(entries) {
  return entries.filter((entry) => !isStaleNetworkEntry(entry))
}

/**
 * The entries that should be disconnected from the adb server.
 * @param {Array<{serial: string, state: string}>} entries - parsed `adb devices`.
 * @returns {Array<object>} the stale ones.
 */
export function staleNetworkEntries(entries) {
  return entries.filter(isStaleNetworkEntry)
}

/**
 * The AVD definitions this machine can boot.
 *
 * Only the AVD names are needed, and they are plain directory names under the
 * AVD home, so this reads the filesystem rather than shelling out to the
 * `emulator` binary (which may not be installed even when AVDs exist).
 * @returns {string[]} AVD names, sorted.
 */
export function listAvds() {
  const home = process.env.ANDROID_AVD_HOME?.trim() || join(homedir(), '.android', 'avd')
  try {
    return readdirSync(home)
      .filter((name) => name.endsWith('.ini') && !name.startsWith('.'))
      .map((name) => name.slice(0, -'.ini'.length))
      .sort()
  } catch {
    return []
  }
}

/**
 * Pick the device a call means.
 *
 * @param {string|undefined} requested - a serial the caller named, if any.
 * @returns {Promise<{serial: string, device: DeviceEntry, devices: DeviceEntry[]}>} the target.
 * @throws with an actionable message when the request is ambiguous or the
 * named device cannot take commands.
 */
export async function resolveTarget(requested) {
  const { devices, adb: adbProbe } = await listDevices()
  if (!adbProbe.ok) {
    throw new Error(`adb 不可用：${adbProbe.error ?? '未知原因'}`)
  }
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (wanted !== '') {
    const found = devices.find((device) => device.serial === wanted)
    if (found === undefined) {
      const available = devices.map((device) => `${device.serial}（${device.state}）`).join('、')
      throw new Error(
        `没有找到设备 ${wanted}。当前可见：${available || '（无）'}。` +
          '若通过 Wi-Fi 连接，确认 adb connect 仍有效；USB 设备确认已授权调试。',
      )
    }
    if (!found.online) {
      throw new Error(
        found.state === 'unauthorized'
          ? `设备 ${found.serial} 尚未授权：请在手机上接受「允许 USB 调试」提示，然后重试。`
          : `设备 ${found.serial} 当前状态为 ${found.state}，无法接受命令。`,
      )
    }
    return { serial: found.serial, device: found, devices }
  }

  const online = devices.filter((device) => device.online)
  if (online.length === 1) return { serial: online[0].serial, device: online[0], devices }
  if (online.length === 0) {
    const offline = devices.filter((device) => device.state === 'unauthorized')
    if (offline.length > 0) {
      throw new Error(
        `设备 ${offline.map((device) => device.serial).join('、')} 尚未授权：请在手机上接受「允许 USB 调试」提示。`,
      )
    }
    throw new Error('没有可用的 Android 设备。启动模拟器（可用 android_boot 传 AVD 名）或用 USB 连接手机并开启 USB 调试。')
  }
  // More than one: never guess, because a tap has real consequences.
  throw new Error(
    `有 ${online.length} 台设备在线，请用 serial 指定目标：${online.map((device) => `${device.serial}（${device.name}）`).join('、')}`,
  )
}

/** Cached display sizes, keyed by serial. */
const displaySizes = new Map()

/** Cached physical identities, keyed by adb serial. */
const deviceIdentities = new Map()

/**
 * The serial number of the *phone* behind an adb serial.
 *
 * One phone can appear under several adb serials — its USB one and its Wi-Fi
 * address — and those are the same device as far as the user is concerned. Only
 * the phone's own serial number says so: the model and codename in `adb devices -l`
 * are shared by every phone of that model, so two identical phones would be
 * mistaken for one.
 * @param {string} serial - the adb serial.
 * @returns {Promise<string>} the phone's serial, or `''` when it cannot be read.
 */
export async function deviceIdentity(serial) {
  const cached = deviceIdentities.get(serial)
  if (cached !== undefined) return cached
  for (const property of ['ro.serialno', 'ro.boot.serialno']) {
    const value = (await deviceText(serial, `getprop ${property}`).catch(() => '')).trim()
    if (value !== '') {
      deviceIdentities.set(serial, value)
      return value
    }
  }
  return ''
}

/**
 * The device's current display resolution.
 *
 * `screenrecord` refuses `WIDTHx0`, so the stream needs both dimensions; they
 * are read from `wm size` (which reports the *override* when one is set) and
 * fall back to `dumpsys` when `wm` is unavailable on an old build.
 * @param {string} serial - the device.
 * @returns {Promise<{width: number, height: number}|undefined>} the resolution.
 */
export async function displaySize(serial, options = {}) {
  // Cached per device: this is read to size a stream and to report the device's
  // native width to the panel, and a `wm size` spawn per read would show up in the
  // device list's latency. A rotation is the only thing that changes it, and the
  // stream asks for a fresh read when it restarts for exactly that reason.
  if (options.fresh !== true && displaySizes.has(serial)) return displaySizes.get(serial)
  try {
    const text = (await runAdb(['shell', 'wm size'], { serial, timeoutMs: 8000 })).stdout.toString('utf8')
    // "Physical size: 1256x2760" and an optional "Override size: WxH".
    const overrides = [...text.matchAll(/Override size:\s*(\d+)x(\d+)/g)]
    const sizes = [...text.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)]
    const chosen = overrides.length > 0 ? overrides[overrides.length - 1] : sizes[sizes.length - 1]
    if (chosen !== undefined) {
      const width = Number(chosen[1])
      const height = Number(chosen[2])
      if (width > 0 && height > 0) {
        displaySizes.set(serial, { width, height })
        return { width, height }
      }
    }
  } catch {
    /* fall through to dumpsys */
  }
  try {
    const text = (await runAdb(['shell', 'dumpsys display'], { serial, timeoutMs: 8000 })).stdout.toString('utf8')
    const match = /real\s+(\d+)\s*x\s*(\d+)/.exec(text) ?? /(\d+)x(\d+)/.exec(text)
    if (match !== null) {
      const size = { width: Number(match[1]), height: Number(match[2]) }
      displaySizes.set(serial, size)
      return size
    }
  } catch {
    /* no size available */
  }
  return undefined
}
