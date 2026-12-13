/**
 * Looking at and touching a device.
 *
 * Everything the agent tools need to inspect or drive a screen lives here, kept
 * apart from tool schemas so the same operations serve both the agent and the
 * panel's own controls (a tap from the UI must mean exactly what a tap from a
 * tool means).
 *
 * Two device quirks shape this module:
 *
 *   - `uiautomator dump` writes a file on the device and prints a path, so a
 *     tree read costs a dump plus a read — but it is the only structured view of
 *     a screen that works without an accessibility service;
 *   - `input text` does not accept spaces or shell metacharacters, and cannot
 *     type non-ASCII at all. ASCII text is therefore escaped for the device
 *     shell; a non-ASCII payload goes through ADBKeyboard's base64 broadcast when
 *     that IME is installed, and is refused with an explanation otherwise —
 *     never silently typed as something else.
 *
 * @module dsh-android/device-ops
 */
import { adbOrThrow, deviceText, deviceTry, runAdb } from './adb.js'

/**
 * Screenshot one device as PNG bytes.
 *
 * `screencap -p` over `exec-out` is used rather than a file plus `pull`: it is
 * one round trip instead of three, and no temporary file is left to go stale.
 * @param {string} serial - the device.
 * @returns {Promise<Buffer>} PNG bytes.
 */
export async function screenshotPng(serial) {
  return adbOrThrow(['exec-out', 'screencap -p'], { serial, timeoutMs: 20_000 })
}

/**
 * Read the pixel size from a PNG's IHDR without decoding it.
 * @param {Buffer} png - PNG bytes.
 * @returns {{width: number, height: number}|undefined} the size.
 */
export function pngSize(png) {
  if (png.length < 24) return undefined
  if (png.readUInt32BE(12) !== 0x49484452) return undefined
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
}

/**
 * Decode the XML `uiautomator` produces into flat nodes.
 *
 * The bounds attribute arrives as `[x1,y1][x2,y2]`, and a tap wants a centre in
 * screen pixels, so bounds are normalised here once rather than in every caller.
 * @param {string} xml - the dump contents.
 * @returns {Array<object>} nodes in document order.
 */
export function parseUiTree(xml) {
  const nodes = []
  const nodePattern = /<node\b([^>]*?)\/?>/g
  let match
  while ((match = nodePattern.exec(xml)) !== null) {
    const attributes = {}
    const attributePattern = /([\w:-]+)="([^"]*)"/g
    let attribute
    while ((attribute = attributePattern.exec(match[1])) !== null) {
      attributes[attribute[1]] = decodeEntities(attribute[2])
    }
    const bounds = parseBounds(attributes.bounds)
    const node = {
      text: attributes.text ?? '',
      contentDesc: attributes['content-desc'] ?? '',
      resourceId: attributes['resource-id'] ?? '',
      className: attributes.class ?? '',
      package: attributes.package ?? '',
      clickable: attributes.clickable === 'true',
      enabled: attributes.enabled === 'true',
      focused: attributes.focused === 'true',
      scrollable: attributes.scrollable === 'true',
      selected: attributes.selected === 'true',
      checked: attributes.checked === 'true',
      checkable: attributes.checkable === 'true',
      longClickable: attributes['long-clickable'] === 'true',
      bounds,
      center: bounds === undefined ? undefined : { x: Math.round((bounds.left + bounds.right) / 2), y: Math.round((bounds.top + bounds.bottom) / 2) },
    }
    nodes.push(node)
  }
  return nodes
}

/**
 * @param {string} text - escaped XML text.
 * @returns {string} the literal text.
 */
function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * @param {string} text - `[x1,y1][x2,y2]`.
 * @returns {{left: number, top: number, right: number, bottom: number}|undefined} the box.
 */
export function parseBounds(text) {
  if (typeof text !== 'string') return undefined
  const match = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(text)
  if (match === null) return undefined
  return { left: Number(match[1]), top: Number(match[2]), right: Number(match[3]), bottom: Number(match[4]) }
}

/**
 * Dump the current window hierarchy.
 * @param {string} serial - the device.
 * @returns {Promise<{nodes: Array<object>, xml: string}>} the parsed tree.
 */
export async function readUiTree(serial) {
  // `--compressed` is materially smaller over adb; some builds lack it, so a
  // failure retries the plain form before giving up.
  let result = await deviceTry(serial, 'uiautomator dump --compressed /sdcard/dsh-ui.xml', { timeoutMs: 30_000 })
  if (result.code !== 0 || !/dumped to/i.test(result.stdout)) {
    result = await deviceTry(serial, 'uiautomator dump /sdcard/dsh-ui.xml', { timeoutMs: 30_000 })
  }
  if (result.code !== 0 && !/dumped to/i.test(result.stdout)) {
    throw new Error(`无法读取界面层级：${(result.stderr || result.stdout).trim() || 'uiautomator 无输出'}`)
  }
  const xml = await deviceText(serial, 'cat /sdcard/dsh-ui.xml', { timeoutMs: 30_000 })
  return { nodes: parseUiTree(xml), xml }
}

/**
 * Escape text for a device-side shell.
 *
 * `input text` receives its argument through the device's own `sh`, where a
 * space separates arguments and `$`, quotes and backticks are interpreted. Each
 * character is wrapped singly, which survives that shell and needs no device
 * support at all.
 * @param {string} text - the literal text.
 * @returns {string} shell-safe text.
 */
export function shellQuoteText(text) {
  // Every character outside the safe set is single-quoted, and a single quote
  // itself cannot appear inside a single-quoted string: it has to be written as
  // `'\''` (close, escaped quote, reopen). Writing `'''` instead left the string
  // unterminated — apostrophes were a shell syntax error, and text crafted around
  // one could run another command.
  return text.replace(/[^a-zA-Z0-9_.,/@-]/g, (character) =>
    // A quote cannot be wrapped in quotes; it has to be escaped outside them.
    character === "'" ? "\\'" : `'${character}'`,
  )
}

/**
 * Type text into the focused field.
 * @param {string} serial - the device.
 * @param {string} text - what to type.
 * @returns {Promise<void>} resolves once `input` returned.
 * @throws when the text cannot be typed, rather than typing something else.
 */
export async function inputText(serial, text) {
  if (text === '') return
  if (/[^\u0000-\u007f]/.test(text)) {
    await inputTextNonAscii(serial, text)
    return
  }
  await adbOrThrow(['shell', `input text ${prepareInputText(text)}`], { serial, timeoutMs: 20_000 })
}

/** ADBKeyboard's package: the only practical way to send non-ASCII text over adb. */
const ADB_KEYBOARD_PACKAGE = 'com.android.adbkeyboard'

/** Per-device answers to "is ADBKeyboard installed?", keyed by serial. */
const adbKeyboardCache = new Map()

/**
 * Whether the device has the ADBKeyboard IME installed.
 *
 * `input text` cannot type outside ASCII, so a Chinese (or any non-ASCII) payload
 * has exactly one path: ADBKeyboard's broadcast receiver. Whether that package is
 * installed decides between sending the text and refusing it, and the answer is
 * cached per device because `pm list packages` costs a device round trip.
 * @param {string} serial - the device.
 * @returns {Promise<boolean>} whether `com.android.adbkeyboard` is installed.
 * @throws when the package list itself could not be read (a failed probe is not
 * an answer of "absent").
 */
export async function hasAdbKeyboard(serial) {
  const cached = adbKeyboardCache.get(serial)
  if (cached !== undefined) return cached
  const text = await deviceText(serial, 'pm list packages')
  const present = text
    .split('\n')
    .map((line) => line.trim())
    .includes(`package:${ADB_KEYBOARD_PACKAGE}`)
  adbKeyboardCache.set(serial, present)
  return present
}

/**
 * Type non-ASCII text through ADBKeyboard's base64 broadcast.
 *
 * The standard is `am broadcast -a ADB_INPUT_B64 --es msg <base64 of the UTF-8
 * text>`; ADBKeyboard decodes the base64 itself, which makes spaces and every
 * non-ASCII character safe to send (there is no shell quoting or `%s` involved).
 * The IME must be installed *and selected as the current input method* — a
 * broadcast to a non-active IME has nothing to insert into — so the error says so.
 * @param {string} serial - the device.
 * @param {string} text - the text to type, at least one non-ASCII character.
 * @returns {Promise<void>} resolves once the broadcast was acknowledged.
 * @throws when ADBKeyboard is not installed.
 */
export async function inputTextNonAscii(serial, text) {
  if (!(await hasAdbKeyboard(serial))) {
    throw new Error(
      'adb 的 `input text` 只能输入 ASCII，且设备上没有 ADBKeyboard 输入法（com.android.adbkeyboard）。' +
        '请安装 ADBKeyboard 并在「设置 → 系统 → 语言和输入法」中启用、切为当前输入法后重试；已拒绝执行，以免输错内容。',
    )
  }
  // The base64 alphabet contains no shell metacharacters; single quotes keep it one argument.
  const base64 = Buffer.from(text, 'utf8').toString('base64')
  await adbOrThrow(['shell', `am broadcast -a ADB_INPUT_B64 --es msg '${base64}'`], { serial, timeoutMs: 20_000 })
}

/**
 * Map a friendly key name to the Android keycode constant.
 *
 * Shared by the one-shot path and the persistent input channel. `recents` has no
 * `KEYCODE_RECENTS` on Android — the constant is `KEYCODE_APP_SWITCH` — so naive
 * upper-casing would send a name the device silently ignores.
 * @param {string} key - a numeric code, a `KEYCODE_*` name, or a friendly name.
 * @returns {string} the argument for `input keyevent`.
 */
export function resolveKeycode(key) {
  if (/^\d+$/.test(key)) return key
  // A caller-supplied keycode is interpolated into a device shell command, so only
  // the shapes `input keyevent` accepts are allowed through. Without this,
  // `KEYCODE_HOME; id` would run as a second command on the device.
  if (/^KEYCODE_[A-Z0-9_]+$/.test(key)) return key
  if (key.startsWith('KEYCODE_')) throw new Error(`无效的按键名：${key}`)
  const ALIASES = {
    recents: 'KEYCODE_APP_SWITCH',
    overview: 'KEYCODE_APP_SWITCH',
    appswitch: 'KEYCODE_APP_SWITCH',
    menu: 'KEYCODE_MENU',
    back: 'KEYCODE_BACK',
    home: 'KEYCODE_HOME',
    power: 'KEYCODE_POWER',
    enter: 'KEYCODE_ENTER',
    delete: 'KEYCODE_DEL',
    del: 'KEYCODE_DEL',
    volumeup: 'KEYCODE_VOLUME_UP',
    volumedown: 'KEYCODE_VOLUME_DOWN',
    awake: 'KEYCODE_WAKEUP',
    sleep: 'KEYCODE_SLEEP',
    camera: 'KEYCODE_CAMERA',
    search: 'KEYCODE_SEARCH',
    tab: 'KEYCODE_TAB',
    escape: 'KEYCODE_ESCAPE',
    space: 'KEYCODE_SPACE',
  }
  return ALIASES[key.toLowerCase().replace(/[-_]/g, '')] ?? `KEYCODE_${key.toUpperCase()}`
}

/**
 * Turn literal text into the argument `input text` expects.
 *
 * `input text` takes its text through the device's own `sh`, where spaces split
 * arguments and quotes and `$` are interpreted, and it cannot type anything
 * outside ASCII at all. Both constraints are handled here so the one-shot path
 * and the persistent channel behave identically.
 * @param {string} text - the literal text.
 * @returns {string} the escaped argument.
 * @throws when the text cannot be typed, rather than typing something else.
 */
export function prepareInputText(text) {
  if (/[^\u0000-\u007f]/.test(text)) {
    throw new Error(
      'adb 的 `input text` 只能输入 ASCII。包含中文等字符时，请安装并启用 ADBKeyboard 输入法后改用粘贴，' +
        '或先由设备侧输入法写入内容。已拒绝执行，以免输错内容。',
    )
  }
  // `input text` uses %s for a space; `%` itself is literal (there is no `%%`
  // escape), so doubling it typed `50%%` for `50%` and turned `50%sale` into
  // `50% ale`. A literal `%s` in the caller's text is refused rather than retyped.
  if (text.includes('%s')) {
    throw new Error('adb 的 `input text` 会把 %s 当作空格，文本中含 %s 无法原样输入，已拒绝执行。')
  }
  const prepared = text.replace(/ /g, '%s')
  return shellQuoteText(prepared)
}

/**
 * Send a key event by name.
 * @param {string} serial - the device.
 * @param {string} key - e.g. `KEYCODE_ENTER` or `enter`.
 * @returns {Promise<void>} resolves once sent.
 */
export async function pressKey(serial, key) {
  await adbOrThrow(['shell', `input keyevent ${resolveKeycode(key)}`], { serial, timeoutMs: 15_000 })
}

/**
 * Tap at a pixel.
 * @param {string} serial - the device.
 * @param {number} x - pixels.
 * @param {number} y - pixels.
 * @returns {Promise<void>} resolves once sent.
 */
export async function tap(serial, x, y) {
  await adbOrThrow(['shell', `input tap ${Math.round(x)} ${Math.round(y)}`], { serial, timeoutMs: 15_000 })
}

/**
 * Drag in a straight line, which is also how scrolling is expressed.
 * @param {string} serial - the device.
 * @param {number} x1 - start x.
 * @param {number} y1 - start y.
 * @param {number} x2 - end x.
 * @param {number} y2 - end y.
 * @param {number} durationMs - how long the drag takes.
 * @returns {Promise<void>} resolves once sent.
 */
export async function swipe(serial, x1, y1, x2, y2, durationMs = 300) {
  const args = ['shell', `input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${Math.round(durationMs)}`]
  await adbOrThrow(args, { serial, timeoutMs: 30_000 })
}

/**
 * Scroll a screen by a fraction of its height, away from the gesture bars.
 *
 * Swiping near the very bottom edge is swallowed by Android's gesture
 * navigation, so the path stays inside a safe band; that is why callers ask for
 * a direction instead of supplying raw coordinates.
 * @param {string} serial - the device.
 * @param {'up'|'down'|'left'|'right'} direction - the direction *content* moves.
 * @param {number} amount - fraction of the screen to travel, 0..1.
 * @param {{x?: number, y?: number}} [anchor] - start point as a fraction.
 * @returns {Promise<void>} resolves once sent.
 */
export async function scroll(serial, direction, amount = 0.6, anchor = {}) {
  const size = await screenSize(serial)
  const travel = Math.max(0.05, Math.min(0.95, amount))
  const cx = Math.round((anchor.x ?? 0.5) * size.width)
  const cy = Math.round((anchor.y ?? 0.5) * size.height)
  // Keep the whole path 10% away from every edge: gesture navigation owns the
  // bottom strip and a swipe that starts there never reaches the app.
  const minY = Math.round(size.height * 0.1)
  const maxY = Math.round(size.height * 0.9)
  const minX = Math.round(size.width * 0.1)
  const maxX = Math.round(size.width * 0.9)
  const spanY = Math.round((maxY - minY) * 0.8 * travel)
  const spanX = Math.round((maxX - minX) * 0.8 * travel)
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value))
  let from
  let to
  if (direction === 'down') {
    // Content moves down: the finger moves up, revealing content above.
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
  await swipe(serial, from.x, from.y, to.x, to.y, 300)
}

/** Cached screen sizes, keyed by serial. */
const sizeCache = new Map()

/**
 * The device's current screen size, from `wm size` (which honours an override).
 * @param {string} serial - the device.
 * @returns {Promise<{width: number, height: number}>} pixels.
 */
export async function screenSize(serial) {
  const cached = sizeCache.get(serial)
  if (cached !== undefined) return cached
  const text = await deviceText(serial, 'wm size', { timeoutMs: 10_000 })
  const overrides = [...text.matchAll(/Override size:\s*(\d+)x(\d+)/g)]
  const sizes = [...text.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)]
  const chosen = overrides.length > 0 ? overrides[overrides.length - 1] : sizes[sizes.length - 1]
  const size = chosen === undefined ? { width: 1080, height: 1920 } : { width: Number(chosen[1]), height: Number(chosen[2]) }
  sizeCache.set(serial, size)
  return size
}

/**
 * Forget a cached screen size — after a rotation or a `wm size` reset.
 * @param {string} [serial] - one device, or every device when omitted.
 */
export function invalidateScreenSize(serial) {
  if (serial === undefined) sizeCache.clear()
  else sizeCache.delete(serial)
}

/**
 * The current rotation, in degrees, for mapping a panel tap to the screen.
 * @param {string} serial - the device.
 * @returns {Promise<number>} 0, 90, 180 or 270.
 */
export async function rotation(serial) {
  const result = await deviceTry(serial, 'dumpsys input | grep -m1 -i surfaceOrientation', { timeoutMs: 10_000 })
  const match = /surfaceOrientation:\s*(\d)/.exec(result.stdout)
  return match === null ? 0 : Number(match[1]) * 90
}

/**
 * Find the nodes whose visible text or content description matches a query.
 * @param {Array<object>} nodes - a parsed tree.
 * @param {string} query - the text to look for.
 * @returns {Array<object>} matches, exact ones first.
 */
export function findText(nodes, query) {
  const needle = query.trim().toLowerCase()
  if (needle === '') return []
  const exact = []
  const partial = []
  for (const node of nodes) {
    const candidates = [node.text, node.contentDesc].filter((value) => value !== '')
    if (candidates.length === 0) continue
    if (candidates.some((value) => value.trim().toLowerCase() === needle)) exact.push(node)
    else if (candidates.some((value) => value.toLowerCase().includes(needle))) partial.push(node)
  }
  return [...exact, ...partial]
}

/**
 * Run one adb shell command on the device and return its text.
 * @param {string} serial - the device.
 * @param {string} command - the command.
 * @returns {Promise<string>} stdout.
 */
export async function shellText(serial, command) {
  return deviceText(serial, command)
}

/**
 * Read the whole current logcat ring.
 * @param {string} serial - the device.
 * @param {object} [options] - filters.
 * @param {string} [options.duration] - accepted for symmetry; ignored on a snapshot.
 * @param {string} [options.grep] - a JavaScript regex applied client-side.
 * @returns {Promise<string>} log text, tail-limited.
 */
export async function readLogcat(serial, options = {}) {
  // `-v epoch` keeps the timestamps machine-readable and timezone-free, and the
  // buffer is honoured: a caller asking for crashes must not get the main buffer.
  const args = ['logcat', '-d', '-v', 'epoch']
  for (const name of options.buffer === 'all' ? ['main', 'system', 'crash'] : [options.buffer ?? 'main']) {
    args.push('-b', name)
  }
  if (options.tag !== undefined && options.tag !== '') {
    args.push('-s', options.tag)
  } else if (options.priority !== undefined) {
    args.push('*:' + options.priority)
  }
  const result = await runAdb(args, { serial, timeoutMs: 30_000 })
  let text = result.stdout.toString('utf8')
  if (options.bundleId !== undefined && options.bundleId !== '') {
    text = text
      .split('\n')
      .filter((line) => line.includes(options.bundleId))
      .join('\n')
  }
  if (options.grep !== undefined && options.grep !== '') {
    let pattern
    try {
      pattern = new RegExp(options.grep)
    } catch {
      pattern = undefined
    }
    if (pattern !== undefined) {
      text = text
        .split('\n')
        .filter((line) => pattern.test(line))
        .join('\n')
    }
  }
  return text
}
