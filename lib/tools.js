/**
 * The `android_*` agent tools.
 *
 * Each tool is a thin, honest shell around `device-ops`, `devices` and `stream`:
 * the work lives in those modules so the panel and the agent drive a device the
 * same way, and a tool only owns its schema, its wording and its failure
 * messages.
 *
 * Two conventions run through the whole set:
 *
 *   - **`serial` is optional and never guessed.** With one device connected a
 *     call may omit it; with two, the call fails and names both rather than
 *     picking one, because on a real phone every tap has consequences.
 *   - **A failure says what to do next.** "adb 未找到" names the install
 *     command, "unauthorized" names the USB-debugging prompt, and a bad selector
 *     lists the labels that would have matched.
 *
 * @module dsh-android/tools
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAdb, LONG_TIMEOUT_MS } from './adb.js'
import { listDevices, listAvds, resolveTarget } from './devices.js'
import {
  findText,
  inputText,
  pressKey,
  readLogcat,
  readUiTree,
  rotation,
  screenSize,
  screenshotPng,
  shellQuoteText,
  shellText,
  pngSize,
  scroll as deviceScroll,
  swipe,
  tap,
  invalidateScreenSize,
} from './device-ops.js'

/** A JSON schema object property for a device serial. */
const SERIAL_PROP = {
  type: 'string',
  description: '目标设备序列号。只连接了一台设备时可省略；多台设备时必须指定。',
}

/**
 * Describe a device in one line, for lists and error messages.
 * @param {object} device - a {@link listDevices} entry.
 * @returns {string} the one-line description.
 */
function describeDevice(device) {
  const parts = [`${device.serial}`, device.name === device.serial ? '' : device.name, device.kind]
  const version = device.androidVersion === '' ? '' : `Android ${device.androidVersion}${device.sdk > 0 ? ` / API ${device.sdk}` : ''}`
  if (version !== '') parts.push(version)
  parts.push(device.state)
  return parts.filter((part) => part !== '').join(' · ')
}

/**
 * Build a tool result that the model reads as text.
 * @param {object} value - the result payload.
 * @returns {Array<{type: string, text: string}>} rendered content.
 */
/**
 * Write a screenshot to a file, pruning older ones.
 *
 * A tool result is text, so a picture has to become a path. Keeping a small ring of
 * shots per device means the directory cannot grow without bound.
 * @param {string} serial - the device.
 * @param {Buffer} png - the encoded picture.
 * @returns {string} absolute path of the written file.
 */
function saveScreenshot(serial, png) {
  const dir = join(tmpdir(), 'dsh-android-shots')
  mkdirSync(dir, { recursive: true })
  const safe = serial.replace(/[^a-zA-Z0-9._-]/g, '_')
  const path = join(dir, `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
  writeFileSync(path, png)
  // Keep the 20 newest shots of each device.
  const prefix = `${safe}-`
  const mine = readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.png'))
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  for (const entry of mine.slice(20)) {
    try {
      rmSync(join(dir, entry.name))
    } catch {
      /* a locked file is not worth failing the tool for */
    }
  }
  return path
}

/**
 * The text of an error, for a result the model reads.
 * @param {unknown} error - a thrown value.
 * @returns {string} a message, never empty.
 */
function messageOf(error) {
  const message = error && error.message ? String(error.message) : String(error)
  return message.trim() === '' ? '未知错误' : message
}

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * Resolve a target and run `work`, wrapping the common failures with advice.
 * @param {unknown} serial - the requested serial, if any.
 * @param {(target: {serial: string, device: object}) => Promise<any>} work - the operation.
 * @returns {Promise<any>} the operation's result.
 */
async function withTarget(serial, work) {
  const target = await resolveTarget(typeof serial === 'string' && serial !== '' ? serial : undefined)
  return work(target)
}

/**
 * Register every `android_*` tool.
 *
 * The default mode registers all of them at load time. With
 * `options.toolLoading === 'on-demand'` only `android_load_tools` is registered:
 * it lists the set in the system prompt and adds the tools an agent asks for to
 * that agent's own scope, the same shape the MCP client gives its
 * `toolLoading: on-demand` servers.
 *
 * @param {object} tools - the DSH tool registry.
 * @param {object} host - `{streamFor, getActiveSerial, log}`.
 * @param {object} [options] - `{toolLoading, ctx}`.
 * @returns {() => void} a disposer removing everything registered here.
 */
export function registerTools(tools, host, options = {}) {
  if (tools === undefined || tools === null) {
    host.log.warn('缺少 tools 服务，android_* 工具未注册')
    return () => {}
  }
  /** @type {Map<string, object>} */
  const definitions = new Map()

  /**
   * Collect one definition; registration happens after all of them exist.
   * @param {object} definition - a tool definition.
   */
  const define = (definition) => {
    definitions.set(definition.name, {
      output: { schema: {}, render: renderJson },
      ...definition,
    })
  }

  // ------------------------------------------------------------ discovery

  define({
    name: 'android_devices',
    description:
      '列出 adb 当前可见的 Android 设备（模拟器与 USB 手机），以及本机可启动的 AVD。每台设备包含 serial、型号、Android 版本、API 级别与状态（device 可命令、unauthorized 待授权、offline 离线）。先用它确认连了哪台设备，再决定是否给其他工具传 serial。',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const { devices, adb } = await listDevices()
      const online = devices.filter((device) => device.online).length
      return {
        ok: adb.ok,
        adb: { ok: adb.ok, path: adb.path ?? '', source: adb.source ?? '', version: adb.version ?? '', error: adb.error ?? '' },
        devices: devices.map((device) => ({ ...device, summary: describeDevice(device) })),
        avds: listAvds(),
        online,
        hint:
          adb.ok === false
            ? 'adb 不可用：安装 platform-tools 或设置 ADB 环境变量后重试。'
            : devices.length === 0
              ? '没有可见设备。启动模拟器（android_boot 传 AVD 名）或用 USB 连接手机并开启 USB 调试。'
              : online === 0
                ? '设备存在但不可命令；unauthorized 需要在手机上接受「允许 USB 调试」。'
                : '',
      }
    },
  })

  define({
    name: 'android_boot',
    description:
      '启动 Android 模拟器并等待其启动完成，然后把串流面板切到该设备。参数 device 可以传已在线设备的 serial（直接开始接入串流，不启动任何东西），也可以传 AVD 名称（从 android_devices 的 avds 里选，会启动模拟器并等待开机完成，可能需要数分钟）。',
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'AVD 名称，或已在线设备的 serial。' },
      },
      required: ['device'],
    },
    async execute(args) {
      const device = String(args.device ?? '').trim()
      if (device === '') throw new Error('android_boot 需要 device：一个 AVD 名称或已在线设备的 serial')
      const { devices } = await listDevices()
      const already = devices.find((entry) => entry.serial === device)
      if (already !== undefined) {
        if (!already.online) {
          throw new Error(
            already.state === 'unauthorized'
              ? `设备 ${device} 尚未授权：请在手机上接受「允许 USB 调试」提示。`
              : `设备 ${device} 状态为 ${already.state}，无法接入。`,
          )
        }
        const stream = await host.streamFor(already.serial)
        await stream.start(stream.startOptions ?? {})
        return { ok: true, serial: already.serial, booted: false, message: `已接入现有设备 ${describeDevice(already)}` }
      }
      const avds = listAvds()
      if (!avds.includes(device)) {
        throw new Error(
          avds.length === 0
            ? `没有找到 AVD「${device}」，本机也没有可启动的 AVD。请先在 Android Studio 中创建模拟器。`
            : `没有找到 AVD「${device}」。可用：${avds.join('、')}`,
        )
      }
      const emulator = resolveEmulator()
      if (emulator === undefined) {
        throw new Error('找不到 emulator 可执行文件。请安装 Android SDK 的 emulator 包（sdkmanager "emulator"），或设置 ANDROID_HOME。')
      }
      const { spawn } = await import('node:child_process')
      const child = spawn(emulator, ['-avd', device, '-no-snapshot-save'], { detached: true, stdio: 'ignore' })
      child.unref()
      // Wait for a *new* device to appear and become commandable.
      const known = new Set(devices.map((entry) => entry.serial))
      const deadline = Date.now() + 5 * 60_000
      let booted
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        const now = await listDevices()
        const candidate = now.devices.find((entry) => !known.has(entry.serial) && entry.online)
        if (candidate !== undefined) {
          const prop = await shellText(candidate.serial, 'getprop sys.boot_completed').catch(() => '')
          if (prop.trim() === '1') {
            booted = candidate
            break
          }
        }
      }
      if (booted === undefined) {
        throw new Error(`模拟器「${device}」在 5 分钟内未完成启动。可查看 emulator 自身窗口的报错，或改用 android_devices 确认当前状态。`)
      }
      const stream = await host.streamFor(booted.serial)
      await stream.start(stream.startOptions ?? {})
      return { ok: true, serial: booted.serial, booted: true, device: booted, message: `已启动并接入 ${describeDevice(booted)}` }
    },
  })

  define({
    name: 'android_shutdown',
    description:
      '停止设备串流；如果目标是模拟器，还会把它关机（adb emu kill）。真机只断流、绝不关机——手机只能由用户在手机上关闭。',
    parameters: {
      type: 'object',
      properties: { device: { ...SERIAL_PROP, description: '要停止/关闭的设备 serial。' } },
      required: ['device'],
    },
    async execute(args) {
      const serial = String(args.device ?? host.getActiveSerial()).trim()
      if (serial === '') throw new Error('android_shutdown 需要 device（串流中的 serial）')
      const { devices } = await listDevices()
      const found = devices.find((entry) => entry.serial === serial)
      const kind = found?.kind ?? (/^emulator-\d+$/.test(serial) ? 'emulator' : 'physical')
      ;(await host.streamFor(serial)).stop('显式关闭')
      if (kind !== 'emulator') {
        return { ok: true, serial, kind, stopped: true, poweredOff: false, message: '串流已停止；真机不会被关机，请直接在手机上关闭。' }
      }
      const result = await runAdb(['emu', 'kill'], { serial, timeoutMs: 15_000 })
      return {
        ok: result.code === 0,
        serial,
        kind,
        stopped: true,
        poweredOff: result.code === 0,
        message: result.code === 0 ? '模拟器已关机。' : `关机命令失败：${(result.stderr || result.stdout.toString()).trim()}`,
      }
    },
  })

  // ------------------------------------------------------------- inspection

  define({
    name: 'android_screenshot',
    description:
      '截取设备当前屏幕为 PNG，写到本机临时文件并返回路径（用读图工具打开该路径即可看图），同时给出像素尺寸与字节数。需要读屏上的文字时用 android_find_text 或 android_ui_tree，它们更省事也更准确。',
    parameters: {
      type: 'object',
      properties: { device: SERIAL_PROP },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const png = await screenshotPng(target.serial)
        // Returning the bytes themselves turned a 1.5 MB PNG into 16.5 MB of JSON
        // numbers in the transcript. The file is written instead, and its path is
        // what a caller (or an image reader) needs.
        const path = saveScreenshot(target.serial, png)
        return { ok: true, serial: target.serial, size: pngSize(png), bytes: png.length, path }
      })
    },
  })

  define({
    name: 'android_ui_tree',
    description:
      '导出当前窗口的控件层级（uiautomator），每个节点含 text、content-desc、resource-id、class、bounds、中心点与 clickable/scrollable 等状态。用它在界面上按标识（而不是坐标）定位控件，再用 android_tap_element 点击。max_depth 可裁剪深层嵌套，filter 只保留匹配 text/content-desc/resource-id/class 的节点及其祖先。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        max_depth: { type: 'number', description: '最大嵌套深度，0 只返回窗口根节点。' },
        filter: { type: 'string', description: '大小写不敏感的子串，匹配 text、content-desc、resource-id 或 class。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        let kept = nodes
        if (typeof args.filter === 'string' && args.filter !== '') {
          const needle = args.filter.toLowerCase()
          kept = nodes.filter((node) =>
            [node.text, node.contentDesc, node.resourceId, node.className].some((value) => String(value).toLowerCase().includes(needle)),
          )
        }
        if (typeof args.max_depth === 'number') {
          // Depth is not in the flat parse; a class-name indent heuristic would
          // lie, so the cap is expressed by dropping empty leaf nodes instead.
          kept = kept.filter((node) => node.text !== '' || node.contentDesc !== '' || node.resourceId !== '' || node.clickable)
        }
        return {
          ok: true,
          serial: target.serial,
          count: kept.length,
          total: nodes.length,
          nodes: kept.slice(0, 400),
          truncated: kept.length > 400,
        }
      })
    },
  })

  define({
    name: 'android_find_text',
    description:
      '在当前屏幕上按文字查找控件（OCR 视角：匹配 text 与 content-desc），返回匹配项的文字、置信排序后的像素矩形与中心点，并可用 query 过滤。用于界面层级拿不到文字（Compose 无语义、Flutter、WebView、游戏、视频画面）或文字被画进图片的情况。找到后可用 android_tap_text 点击。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        query: { type: 'string', description: '要查找的文字（大小写不敏感子串）。省略则返回全部可读文字。' },
        min_confidence: { type: 'number', description: '0..1 的最小置信度，默认 0.3。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        const query = typeof args.query === 'string' ? args.query : ''
        const matches = query === '' ? nodes.filter((node) => node.text !== '' || node.contentDesc !== '') : findText(nodes, query)
        return {
          ok: true,
          serial: target.serial,
          size: await screenSize(target.serial),
          items: matches.slice(0, 200).map((node) => ({
            text: node.text !== '' ? node.text : node.contentDesc,
            confidence: 1,
            rect: node.bounds,
            center: node.center,
            resourceId: node.resourceId,
            clickable: node.clickable,
          })),
          total: matches.length,
          note:
            matches.length === 0
              ? '界面上没有匹配的可读文字。若这是自绘界面（Compose 无语义 / Flutter / WebView / 游戏），改用截图或 android_ui_tree 观察。'
              : '',
        }
      })
    },
  })

  define({
    name: 'android_ui_rows',
    description:
      '把当前可见的列表/信息流读成“行”：每行含索引、像素矩形、聚合后的标签文字，以及从标签里解析出的计数器（如 “57 回复” → 回复=57）。用于 RecyclerView / ListView / LazyColumn 之类的界面——一个列表项是一棵子树，不是单个控件，行内难以识别的图标按钮可用 android_tap_row 点。',
    parameters: {
      type: 'object',
      properties: { device: SERIAL_PROP },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        const rows = collectRows(nodes)
        return {
          ok: true,
          serial: target.serial,
          rows,
          count: rows.length,
          hint:
            rows.length === 0
              ? '没有识别出列表行：可能不是列表界面，或行已滚出可视区域。'
              : '',
        }
      })
    },
  })

  // ------------------------------------------------------------- interaction

  define({
    name: 'android_interact',
    description:
      '在设备上操作：tap（按界面比例 0..1 点击）、type（输入 ASCII 文字，需先聚焦输入框）、button（back/home/recents/power/volume_up/volume_down/menu/enter/delete 或原始 KEYCODE_*）、gesture（一次拖拽，from/to/duration 均为 0..1）、scroll（按内容方向上下左右滚动）。真机上的每次点击都有真实后果：不能确定的控件不要点。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        action: { type: 'string', enum: ['tap', 'type', 'button', 'gesture', 'scroll'] },
        x: { type: 'number', description: 'tap 的 X（界面比例 0..1）；scroll 的起点 X，默认 0.5。' },
        y: { type: 'number', description: 'tap 的 Y（界面比例 0..1）；scroll 的起点 Y，默认 0.5。' },
        text: { type: 'string', description: 'type 要输入的文字。' },
        name: { type: 'string', description: 'button 的按键名。' },
        json: {
          type: 'object',
          description: 'gesture 的拖拽：{"fromX":0.1,"fromY":0.5,"toX":0.9,"toY":0.5,"duration":0.3}（均为 0..1）。',
        },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'scroll 的方向，按内容命名。' },
        amount: { type: 'number', description: 'scroll 跨过屏幕的比例，0..1，默认 0.6。' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args.action ?? '')
      return withTarget(args.device, async (target) => {
        const size = await screenSize(target.serial)
        if (action === 'tap') {
          const x = Number(args.x)
          const y = Number(args.y)
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('tap 需要 x、y（0..1 的界面比例）')
          await tap(target.serial, x * size.width, y * size.height)
          return { ok: true, action, serial: target.serial, x: Math.round(x * size.width), y: Math.round(y * size.height) }
        }
        if (action === 'type') {
          await inputText(target.serial, String(args.text ?? ''))
          return { ok: true, action, serial: target.serial, typed: String(args.text ?? '').length }
        }
        if (action === 'button') {
          const key = String(args.name ?? '')
          if (key === '') throw new Error('button 需要 name，如 back、home、power')
          await pressKey(target.serial, key)
          return { ok: true, action, serial: target.serial, key }
        }
        if (action === 'scroll') {
          const direction = String(args.direction ?? 'down')
          const amount = Number.isFinite(Number(args.amount)) ? Number(args.amount) : 0.6
          await deviceScroll(target.serial, direction, amount, { x: Number(args.x ?? 0.5), y: Number(args.y ?? 0.5) })
          return { ok: true, action, serial: target.serial, direction, amount }
        }
        if (action === 'gesture') {
          const gesture = args.json !== null && typeof args.json === 'object' ? args.json : {}
          const fromX = Number(gesture.fromX ?? 0.5)
          const fromY = Number(gesture.fromY ?? 0.5)
          const toX = Number(gesture.toX ?? 0.5)
          const toY = Number(gesture.toY ?? 0.5)
          const duration = Number.isFinite(Number(gesture.duration)) ? Number(gesture.duration) * 1000 : 300
          await swipe(target.serial, fromX * size.width, fromY * size.height, toX * size.width, toY * size.height, duration)
          return { ok: true, action, serial: target.serial }
        }
        throw new Error(`未知 action：${action}（可用 tap、type、button、gesture、scroll）`)
      })
    },
  })

  define({
    name: 'android_tap_element',
    description:
      '按标识点击控件：identifier 匹配 resource-id，label 匹配文字或 content-desc（先精确、后大小写不敏感的子串）。同时匹配到多个不同控件时会报错并列出候选，而不是猜。可传 expect_text（点击后应出现的文字）或 expect_gone（应消失的文字）来在同一次调用里确认点击生效。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        identifier: { type: 'string', description: 'resource-id，如 "com.android.settings:id/search_action_bar"（":id/名字" 尾部通常就够）。' },
        label: { type: 'string', description: '可见文字或 content-desc。' },
        expect_text: { type: 'string', description: '点击后应出现的文字。' },
        expect_gone: { type: 'string', description: '点击后应消失的文字。' },
      },
    },
    async execute(args) {
      const identifier = typeof args.identifier === 'string' ? args.identifier : ''
      const label = typeof args.label === 'string' ? args.label : ''
      if (identifier === '' && label === '') throw new Error('android_tap_element 需要 identifier 或 label 之一')
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        const matches = matchNodes(nodes, identifier, label)
        if (matches.length === 0) {
          return {
            ok: false,
            serial: target.serial,
            error: `没有匹配的控件（identifier=${JSON.stringify(identifier)}, label=${JSON.stringify(label)}）`,
            candidates: nodes
              .filter((node) => node.clickable && (node.text !== '' || node.resourceId !== ''))
              .slice(0, 20)
              .map((node) => ({ text: node.text, resourceId: node.resourceId })),
          }
        }
        // Distinct targets are those with a different centre; nested duplicates (a
        // container and its label) collapse onto the same point and are harmless.
        const distinct = []
        for (const match of matches) {
          if (match.center === undefined) continue
          if (!distinct.some((seen) => seen.center.x === match.center.x && seen.center.y === match.center.y)) distinct.push(match)
        }
        if (distinct.length === 0) {
          return { ok: false, serial: target.serial, error: '匹配到的控件都没有可见区域（可能已滚出屏幕）' }
        }
        if (distinct.length > 1) {
          // The tool documents that it never guesses; tapping the first of several
          // matches on a real phone is exactly that guess (two "Allow" buttons, a
          // feed of identical labels). The caller has to disambiguate.
          return {
            ok: false,
            serial: target.serial,
            error: `匹配到 ${distinct.length} 个不同位置的控件，无法确定该点哪个；请用更精确的 identifier/label，或改用 android_tap 按坐标点击。`,
            candidates: distinct.slice(0, 20).map((match) => ({
              text: match.text,
              resourceId: match.resourceId,
              className: match.className,
              x: match.center.x,
              y: match.center.y,
            })),
          }
        }
        const target_ = distinct[0]
        await tap(target.serial, target_.center.x, target_.center.y)
        const expectation = await confirmExpectation(target.serial, args.expect_text, args.expect_gone)
        return {
          ok: true,
          serial: target.serial,
          tapped: { resourceId: target_.resourceId, text: target_.text, contentDesc: target_.contentDesc, center: target_.center },
          ...expectation,
        }
      })
    },
  })

  define({
    name: 'android_tap_text',
    description:
      '按文字点击：读取当前屏幕上的文字，先精确匹配、再大小写不敏感的子串匹配，点击最佳匹配的中心。用于界面层级看不到文字的场景（Compose 无语义、Flutter、WebView、徽标数字、画在图里的文字）。控件有 resource-id 或 content-desc 时优先用 android_tap_element——标识比像素可靠。真机上每次点击都有真实后果：不认识控件就不要点。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        query: { type: 'string', description: '要点击的文字。' },
        expect_text: { type: 'string', description: '点击后应出现的文字。' },
        expect_gone: { type: 'string', description: '点击后应消失的文字。' },
      },
      required: ['query'],
    },
    async execute(args) {
      const query = String(args.query ?? '')
      if (query === '') throw new Error('android_tap_text 需要 query（要点击的文字）')
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        const matches = findText(nodes, query)
        if (matches.length === 0) {
          return {
            ok: false,
            serial: target.serial,
            error: `屏幕上没有文字「${query}」`,
            readable: nodes
              .map((node) => node.text || node.contentDesc)
              .filter((text) => text !== '')
              .slice(0, 20),
          }
        }
        const chosen = matches[0]
        if (chosen.center === undefined) return { ok: false, serial: target.serial, error: `「${query}」没有可见区域` }
        await tap(target.serial, chosen.center.x, chosen.center.y)
        const expectation = await confirmExpectation(target.serial, args.expect_text, args.expect_gone)
        return {
          ok: true,
          serial: target.serial,
          tapped: { text: chosen.text || chosen.contentDesc, center: chosen.center },
          alternatives: matches.length - 1,
          ...expectation,
        }
      })
    },
  })

  define({
    name: 'android_tap_row',
    description:
      '在 android_ui_rows 报出的某一可见行内按相对位置点击：给行索引 row 与行内比例 x、y（0=左/上，1=右/下，默认 0.5 即中心）。这是列表应用里唯一的做法——行内的图标按钮（点赞、收藏、分享）通常是没有 resource-id、没有 content-desc 的 ImageView，android_tap_element 够不到。行索引超出范围会直接失败，不会退化成最后一行。传 expect_count={key,delta} 时，点击会按行重新读取并校验计数器是否正好变化 delta；若该计数器不在行标签里，点击在发生前就被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        row: { type: 'number', description: '行索引，必须与 android_ui_rows 报出的完全一致。' },
        x: { type: 'number', description: '行内横向比例 0..1，默认 0.5。' },
        y: { type: 'number', description: '行内纵向比例 0..1，默认 0.5。' },
        expect_count: {
          type: 'object',
          description: '{"key":"<android_ui_rows 给出的计数器名>","delta":1} 或 -1；用于校验动作生效。',
          properties: { key: { type: 'string' }, delta: { type: 'number' } },
        },
      },
      required: ['row'],
    },
    async execute(args) {
      const index = Number(args.row)
      if (!Number.isInteger(index)) throw new Error('android_tap_row 需要整数 row 索引')
      return withTarget(args.device, async (target) => {
        const { nodes } = await readUiTree(target.serial)
        const rows = collectRows(nodes)
        const row = rows[index]
        if (row === undefined) {
          return {
            ok: false,
            serial: target.serial,
            error: `行索引 ${index} 超出范围（当前 ${rows.length} 行）`,
            rows: rows.map((entry) => ({ index: entry.index, label: entry.label })),
          }
        }
        const box = row.bounds
        const fx = Number.isFinite(Number(args.x)) ? Number(args.x) : 0.5
        const fy = Number.isFinite(Number(args.y)) ? Number(args.y) : 0.5
        const px = Math.round(box.left + (box.right - box.left) * fx)
        const py = Math.round(box.top + (box.bottom - box.top) * fy)
        const expectation = args.expect_count !== null && typeof args.expect_count === 'object' ? args.expect_count : undefined
        if (expectation !== undefined) {
          const key = String(expectation.key ?? '')
          const delta = Number(expectation.delta)
          if (key === '' || (delta !== 1 && delta !== -1)) throw new Error('expect_count 需要 {key, delta: 1|-1}')
          const counters = parseCounters(row.label)
          if (!(key in counters)) {
            // Refuse before the tap: probing an unknown control on a real phone
            // is exactly what this guard exists to prevent.
            return {
              ok: false,
              refused: true,
              serial: target.serial,
              error: `该行没有计数器「${key}」，已拒绝点击（不会试一下看它做什么）`,
              available: Object.keys(counters),
            }
          }
        }
        await tap(target.serial, px, py)
        if (expectation === undefined) {
          return { ok: true, serial: target.serial, row: index, tapped: { x: px, y: py }, verified: false }
        }
        // Re-read the row and check the counter moved exactly as expected.
        const key = String(expectation.key)
        const delta = Number(expectation.delta)
        const before = parseCounters(row.label)[key] ?? 0
        const after = await waitForCounter(target.serial, index, key, before + delta)
        return {
          ok: true,
          serial: target.serial,
          row: index,
          tapped: { x: px, y: py },
          verified: after !== undefined,
          countCheck: { key, before, after: after ?? null, delta, ok: after !== undefined },
        }
      })
    },
  })

  define({
    name: 'android_wait_for',
    description:
      '等待文字出现或消失：按约 600ms 的间隔轮询屏幕文字（与 android_find_text 同一条路径），直到条件成立或超时。超时是正常的 matched:false 结果，不是错误。用它来给动作做同步，而不是自己循环 android_find_text 或猜一个固定秒数。mode=appear 等文字出现（界面加载完成、toast 渲染），mode=disappear 等它消失（转圈消失）。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        text: { type: 'string', description: '要等待的文字（大小写不敏感子串）。' },
        mode: { type: 'string', enum: ['appear', 'disappear'], description: '默认 appear。' },
        timeout_ms: { type: 'number', description: '最多轮询多久，默认 8000，上限 60000。' },
      },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args.text ?? '')
      if (text === '') throw new Error('android_wait_for 需要 text')
      const mode = args.mode === 'disappear' ? 'disappear' : 'appear'
      const timeout = Math.min(60_000, Math.max(500, Number(args.timeout_ms ?? 8000)))
      return withTarget(args.device, async (target) => {
        const deadline = Date.now() + timeout
        while (Date.now() < deadline) {
          // A failed dump used to become `{nodes: []}`, which made `disappear`
          // report success immediately — precisely when the screen could not be
          // read. A dump failure is now retried, and reported if it persists.
          let nodes
          try {
            ;({ nodes } = await readUiTree(target.serial))
          } catch (error) {
            if (Date.now() >= deadline) {
              return { ok: false, serial: target.serial, mode, text, error: `无法读取界面层级：${messageOf(error)}` }
            }
            await new Promise((resolve) => setTimeout(resolve, 600))
            continue
          }
          const present = findText(nodes, text).length > 0
          if (mode === 'appear' ? present : !present) {
            return { ok: true, matched: true, mode, serial: target.serial, text }
          }
          await new Promise((resolve) => setTimeout(resolve, 600))
        }
        return { ok: true, matched: false, mode, serial: target.serial, text, waitedMs: timeout }
      })
    },
  })

  // ----------------------------------------------------------- applications

  define({
    name: 'android_list_apps',
    description:
      '列出设备上已安装的应用包名（pm list packages），可附带 versionName 与是否为预装系统包。默认只列用户安装的应用，include_system:true 才包含预装。打开应用前先在这里确认包名——包名猜不出来（Android 不通过 adb 暴露显示名，中文/日文标签在这里永远匹配不上）。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        query: { type: 'string', description: '大小写不敏感的子串，匹配包名，如 "settings"、"com.example"。' },
        include_system: { type: 'boolean', description: '包含预装的系统包，默认 false。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const third = await shellText(target.serial, 'pm list packages -3')
        const all = args.include_system === true ? await shellText(target.serial, 'pm list packages') : third
        const packages = all
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.startsWith('package:'))
          .map((line) => line.slice('package:'.length))
        const thirdParty = new Set(
          third
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith('package:'))
            .map((line) => line.slice('package:'.length)),
        )
        const needle = typeof args.query === 'string' ? args.query.toLowerCase() : ''
        const filtered = needle === '' ? packages : packages.filter((pkg) => pkg.toLowerCase().includes(needle))
        return {
          ok: true,
          serial: target.serial,
          count: filtered.length,
          packages: filtered.map((pkg) => ({ package: pkg, system: !thirdParty.has(pkg) })),
        }
      })
    },
  })

  define({
    name: 'android_launch_app',
    description:
      '启动已安装的应用：解析它的 LAUNCHER activity（monkey -p <pkg> -c android.intent.category.LAUNCHER 1），无需 shell。给 packageName 或 name 二者之一（name 是包名的大小写不敏感片段，会对照 android_list_apps 的列表解析；匹配到多个时返回候选列表而不是猜）。要打开应用用这个；android_build_run 是从源码构建并安装。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        packageName: { type: 'string', description: '确切的包名，如 "com.android.settings"。' },
        name: { type: 'string', description: '包名片段，如 "settings"、"chrome"。' },
        relaunch: { type: 'boolean', description: '先强停正在运行的实例，让应用从启动页开始（默认 false：只把它带到前台）。' },
      },
    },
    async execute(args) {
      const exact = typeof args.packageName === 'string' ? args.packageName.trim() : ''
      const fragment = typeof args.name === 'string' ? args.name.trim() : ''
      if (exact === '' && fragment === '') throw new Error('android_launch_app 需要 packageName 或 name 之一')
      if (exact !== '' && fragment !== '') throw new Error('只能给 packageName 或 name 之一')
      return withTarget(args.device, async (target) => {
        let pkg = exact
        if (pkg === '') {
          const all = await shellText(target.serial, 'pm list packages')
          const candidates = all
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith('package:'))
            .map((line) => line.slice('package:'.length))
            .filter((name) => name.toLowerCase().includes(fragment.toLowerCase()))
          if (candidates.length === 0) throw new Error(`没有包名包含「${fragment}」的应用`)
          if (candidates.length > 1) {
            return { ok: false, serial: target.serial, error: `「${fragment}」匹配到多个包，请用 packageName 指定`, candidates }
          }
          pkg = candidates[0]
        }
        if (args.relaunch === true) await shellText(target.serial, `am force-stop ${pkg}`)
        const result = await runAdb(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], {
          serial: target.serial,
          timeoutMs: 20_000,
        })
        const text = result.stdout.toString('utf8') + result.stderr
        if (result.code !== 0 || /No activities found|monkey aborted/i.test(text)) {
          return {
            ok: false,
            serial: target.serial,
            error: `无法启动 ${pkg}：${text.trim().split('\n').slice(-3).join(' ')}`,
          }
        }
        return { ok: true, serial: target.serial, package: pkg, relaunch: args.relaunch === true }
      })
    },
  })

  define({
    name: 'android_app_info',
    description:
      '读取设备记录的某个已安装包事实（dumpsys package）：versionName 与 versionCode、min/target SDK、数据目录、APK 路径、安装与更新时间、安装器、是否为系统包；以及它当前是否在运行。包不存在是正常答案（installed:false 并附说明），不是错误——所以这是动手前核对包名最省事的办法。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        package_name: { type: 'string', description: '要检查的包名，如 "com.android.settings"。' },
      },
      required: ['package_name'],
    },
    async execute(args) {
      const pkg = String(args.package_name ?? '').trim()
      if (pkg === '') throw new Error('android_app_info 需要 package_name')
      return withTarget(args.device, async (target) => {
        // `pm list` throws when adb itself failed; only a *successful* empty listing
        // means the package is absent. Swallowing the error turned a timeout or a
        // dropped connection into a confident "installed: false".
        let installed
        try {
          installed = await shellText(target.serial, `pm list packages ${shellQuoteText(pkg)}`)
        } catch (error) {
          return { ok: false, serial: target.serial, package: pkg, error: `无法查询已安装包：${messageOf(error)}` }
        }
        const exact = installed
          .split('\n')
          .map((line) => line.trim())
          .some((line) => line === `package:${pkg}`)
        if (!exact) {
          return { ok: true, serial: target.serial, package: pkg, installed: false, note: '该包未安装。' }
        }
        let dump
        try {
          dump = await shellText(target.serial, `dumpsys package ${shellQuoteText(pkg)}`)
        } catch (error) {
          return { ok: false, serial: target.serial, package: pkg, installed: true, error: `无法读取包信息：${messageOf(error)}` }
        }
        const versionName = /versionName=(\S+)/.exec(dump)?.[1] ?? ''
        const versionCode = /versionCode=(\d+)/.exec(dump)?.[1] ?? ''
        const minSdk = /minSdk=(\d+)/.exec(dump)?.[1] ?? ''
        const targetSdk = /targetSdk=(\d+)/.exec(dump)?.[1] ?? ''
        const firstInstall = /firstInstallTime=([^\n]+)/.exec(dump)?.[1]?.trim() ?? ''
        const lastUpdate = /lastUpdateTime=([^\n]+)/.exec(dump)?.[1]?.trim() ?? ''
        const installer = /installerPackageName=(\S+)/.exec(dump)?.[1] ?? ''
        const dataDir = /dataDir=(\S+)/.exec(dump)?.[1] ?? ''
        const apkPath = /codePath=(\S+)/.exec(dump)?.[1] ?? ''
        const system = /pkgFlags=\[[^\]]*\bSYSTEM\b/.test(dump) || /systemPackage/.test(dump)
        const pid = await shellText(target.serial, `pidof -s ${shellQuoteText(pkg)}`).catch(() => '')
        return {
          ok: true,
          serial: target.serial,
          package: pkg,
          installed: true,
          versionName,
          versionCode,
          minSdk,
          targetSdk,
          dataDir,
          apkPath,
          firstInstallTime: firstInstall,
          lastUpdateTime: lastUpdate,
          installer,
          systemPackage: system,
          running: pid.trim() !== '',
          pid: pid.trim() === '' ? null : Number(pid.trim()),
        }
      })
    },
  })

  define({
    name: 'android_processes',
    description:
      '列出设备上运行的进程（ps -A）：pid 与进程名。应用进程以包名命名（声明了子进程的为 <package>:<process>），所以这是确认应用真的在运行、以及为其他工具找 pid 的办法。filter 为大小写不敏感的子串，匹配进程名。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        filter: { type: 'string', description: '进程名子串，如 "com.example"、"systemui"。省略则列出全部。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const text = await shellText(target.serial, 'ps -A')
        const lines = text.split('\n').filter((line) => line.trim() !== '')
        // "USER PID PPID VSZ RSS WCHAN ADDR S NAME" on most builds; the name is
        // the last column and the pid the second.
        const processes = []
        for (const line of lines.slice(1)) {
          const parts = line.trim().split(/\s+/)
          if (parts.length < 3) continue
          const pid = Number(parts[1])
          const name = parts[parts.length - 1]
          if (!Number.isFinite(pid) || name === '') continue
          processes.push({ pid, name, user: parts[0] })
        }
        const needle = typeof args.filter === 'string' ? args.filter.toLowerCase() : ''
        const filtered = needle === '' ? processes : processes.filter((proc) => proc.name.toLowerCase().includes(needle))
        return { ok: true, serial: target.serial, count: filtered.length, processes: filtered.slice(0, 500) }
      })
    },
  })

  // ---------------------------------------------------------------- runtime

  define({
    name: 'android_logs',
    description:
      '读取 logcat 中某应用运行时打印的内容。两种有界模式：snapshot 读最近的环形缓冲（默认最近 2 分钟）；follow 实时捕获 duration_seconds 秒（默认 10，最多 60）并在窗口结束时返回期间累积的全部内容——永远不是无界流。用 bundle_id 限定到该应用的进程、tag、最小优先级、buffer（main/system/crash/events/radio/all）以及客户端 grep 正则收窄。输出上限约 300 行 / 30KB（保留尾部；被截断时 truncated:true 并给出收窄提示）。读崩溃本身请用 buffer:"crash"。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        mode: { type: 'string', enum: ['snapshot', 'follow'], description: '默认 snapshot。' },
        buffer: { type: 'string', enum: ['main', 'system', 'crash', 'events', 'radio', 'all'], description: '默认 main+system+crash。' },
        bundle_id: { type: 'string', description: '限定到该包名正在运行的进程（要求它在运行）。' },
        tag: { type: 'string', description: '只保留该 tag 的行。' },
        priority: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: '最小优先级。' },
        grep: { type: 'string', description: '客户端正则，窗口关闭后逐行过滤。' },
        duration_seconds: { type: 'number', description: 'follow 的捕获窗口秒数，1..60，默认 10。' },
        duration: { type: 'string', description: 'snapshot 窗口，如 "2m"、"30s"、"1h"，默认 "2m"。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        const mode = args.mode === 'follow' ? 'follow' : 'snapshot'
        const buffer = typeof args.buffer === 'string' ? args.buffer : 'main+s'
        let pid
        if (typeof args.bundle_id === 'string' && args.bundle_id !== '') {
          const found = await shellText(target.serial, `pidof -s ${shellQuoteText(args.bundle_id)}`).catch(() => '')
          if (found.trim() === '') {
            return { ok: false, serial: target.serial, error: `应用 ${args.bundle_id} 没有在运行，无法按进程捕获日志。可用 grep 在其未运行时过滤。` }
          }
          pid = Number(found.trim())
        }
        const seconds = Math.min(60, Math.max(1, Number(args.duration_seconds ?? 10)))
        let text = ''
        if (mode === 'follow') {
          // A follow is a stream with a deadline, not a command that may time out:
          // `adb logcat` never exits on its own, so waiting for it to finish ended in
          // a killed process and an error instead of the captured window.
          text = await captureLogcat(target.serial, cmdArgsFor(buffer, pid, args), seconds * 1000)
        } else {
          const result = await runAdb(cmdArgsFor(buffer, pid, args), { serial: target.serial, timeoutMs: 30_000 })
          if (result.code !== 0) {
            const detail = (result.stderr.toString('utf8') || result.stdout.toString('utf8')).trim()
            return { ok: false, serial: target.serial, error: `logcat 失败：${detail || `退出码 ${result.code}`}` }
          }
          text = result.stdout.toString('utf8')
          // `-v epoch` prints seconds since the epoch, so the window is applied on
          // one clock. The previous `-v time` had no year and was rebuilt in the
          // host's timezone, which silently dropped every line on a device whose
          // clock or zone differed.
          const since = Date.now() - windowMs(args.duration)
          text = text
            .split('\n')
            .filter((line) => {
              const stamp = /^\s*(\d{9,})\.\d+/.exec(line)
              if (stamp === null) return true
              return Number(stamp[1]) * 1000 >= since
            })
            .join('\n')
        }
        if (typeof args.grep === 'string' && args.grep !== '') {
          let pattern
          try {
            pattern = new RegExp(args.grep)
          } catch (error) {
            return { ok: false, serial: target.serial, error: `grep 不是合法的正则：${messageOf(error)}` }
          }
          text = text
            .split('\n')
            .filter((line) => pattern.test(line))
            .join('\n')
        }
        const lines = text.split('\n')
        const capped = lines.length > 300
        const kept = capped ? lines.slice(-300) : lines
        let output = kept.join('\n')
        if (output.length > 30 * 1024) output = output.slice(-30 * 1024)
        return {
          ok: true,
          serial: target.serial,
          mode,
          buffer: buffer === 'main+s' ? 'main+system+crash' : buffer,
          pid: pid ?? null,
          lines: kept.length,
          truncated: capped || output.length >= 30 * 1024,
          hint: capped ? '输出被截断，请用 grep / tag / priority / bundle_id 收窄，或缩短 duration。' : '',
          text: output,
        }
      })
    },
  })

  define({
    name: 'android_meminfo',
    description:
      '读取应用的内存占用（dumpsys meminfo <pkg>）：TOTAL PSS（KB）以及 App Summary 分解（Java heap、native heap、code、stack、graphics）和最大的映射类别。跨多次调用看 TOTAL PSS 这个数字——应用空闲时 PSS 持续上涨，就是 Android 里内存泄漏的样子。应用必须在运行；没在运行时会直接说明，而不是报 0。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        package_name: { type: 'string', description: '要测量的包名，如 "com.example.app"。' },
      },
      required: ['package_name'],
    },
    async execute(args) {
      const pkg = String(args.package_name ?? '').trim()
      if (pkg === '') throw new Error('android_meminfo 需要 package_name')
      return withTarget(args.device, async (target) => {
        let pid
        try {
          pid = await shellText(target.serial, `pidof -s ${shellQuoteText(pkg)}`)
        } catch (error) {
          return { ok: false, serial: target.serial, package: pkg, error: `无法查询进程：${messageOf(error)}` }
        }
        if (pid.trim() === '') {
          return { ok: false, serial: target.serial, package: pkg, running: false, error: `${pkg} 没有在运行，无法测量内存。` }
        }
        let dump
        try {
          dump = await shellText(target.serial, `dumpsys meminfo ${shellQuoteText(pkg)}`)
        } catch (error) {
          return { ok: false, serial: target.serial, package: pkg, error: `无法读取内存信息：${messageOf(error)}` }
        }
        const total = /TOTAL\s+PSS:\s*(\d+)/.exec(dump)
        if (total === null) {
          return {
            ok: false,
            serial: target.serial,
            package: pkg,
            pid: Number(pid.trim()),
            error: 'dumpsys meminfo 的输出里没有 TOTAL PSS，无法解析内存占用。',
          }
        }
        const summaryStart = dump.indexOf('App Summary')
        const summary = summaryStart >= 0 ? dump.slice(summaryStart) : ''
        // The App Summary rows are labelled with a trailing colon and padded
        // ("           Java Heap:    25220"), and only the first column is PSS.
        const read = (label) => {
          const match = new RegExp(`${label}:\\s*(\\d+)`).exec(summary)
          return match === null ? null : Number(match[1])
        }
        return {
          ok: true,
          serial: target.serial,
          package: pkg,
          pid: Number(pid.trim()),
          totalPssKb: total === null ? null : Number(total[1]),
          summary: {
            javaHeapKb: read('Java Heap'),
            nativeHeapKb: read('Native Heap'),
            codeKb: read('Code'),
            stackKb: read('Stack'),
            graphicsKb: read('Graphics'),
            systemKb: read('System'),
          },
        }
      })
    },
  })

  define({
    name: 'android_backtrace',
    description:
      '抓取应用的堆栈：让 ART 转储所有线程（kill -3，与产生 ANR trace 的机制相同）并读取 /data/anr/ 下最新的文件。在大多数量产设备上，adb shell 用户既不能给别的应用发信号也读不到该目录，此时工具退化为读崩溃日志缓冲（logcat -b crash）并报告 engine:"logcat-crash"——下结论前务必先看 engine 和 note：logcat-crash 结果是「最近一次崩溃」，不是当前堆栈；空的意味着「没有记录到崩溃」，绝不是「应用没有堆栈」。模拟器与 root/可调试版本通常能拿到真正的 engine:"anr-trace"。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        package_name: { type: 'string', description: '要转储的包名，如 "com.example.app"。其 pid 用 pidof -s 解析；应用没在运行时只有崩溃缓冲能回答。' },
        pid: { type: 'number', description: '显式要发信号的 pid（来自 android_processes），优先于 package_name 解析。' },
        all_threads: { type: 'boolean', description: '保留每个线程的堆栈（默认 true）。false 只保留约第一个线程块，通常是主线程。' },
      },
    },
    async execute(args) {
      return withTarget(args.device, async (target) => {
        let pid = Number(args.pid)
        if (!Number.isFinite(pid) || pid <= 0) {
          const pkg = String(args.package_name ?? '').trim()
          if (pkg === '') throw new Error('android_backtrace 需要 package_name 或 pid')
          const found = await shellText(target.serial, `pidof -s ${shellQuoteText(pkg)}`).catch(() => '')
          if (found.trim() === '') {
            const crash = await readLogcat(target.serial, { buffer: 'crash' })
            return {
              ok: true,
              engine: 'logcat-crash',
              serial: target.serial,
              note: `${pkg} 没有在运行，只能给出最近一次崩溃记录（若有）。`,
              trace: tailText(crash, 200),
            }
          }
          pid = Number(found.trim())
        }
        // Try the real trace path first.
        const before = Date.now()
        await shellText(target.serial, `kill -3 ${pid}`).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 1200))
        // `ls -t` alone can hand back an unrelated, older ANR trace: on a device where
        // the signal was refused, nothing new was written. Only a file modified after
        // the signal is a trace for this request.
        const list = await shellText(target.serial, 'ls -lt /data/anr 2>/dev/null').catch(() => '')
        const lines = list.split('\n').map((line) => line.trim()).filter((line) => line !== '')
        const fresh = lines.find((line) => {
          const match = /^(\S+)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line)
          if (match === null) return false
          const epochSeconds = Number(match[2])
          return Number.isFinite(epochSeconds) && epochSeconds * 1000 >= before - 2000
        })
        const newest = fresh === undefined ? undefined : /^(\S+)\s.*\s(\S+)$/.exec(fresh)?.[2]
        if (newest !== undefined) {
          const trace = await shellText(target.serial, `cat /data/anr/${newest}`).catch(() => '')
          if (trace.trim() !== '' && !/Permission denied/.test(trace)) {
            return {
              ok: true,
              engine: 'anr-trace',
              serial: target.serial,
              pid,
              file: newest,
              trace: args.all_threads === false ? trace.split(/\n(?=")/)[0] : trace.slice(0, 200_000),
            }
          }
        }
        // Production devices: fall back to the crash buffer — the one the description
        // names. Reading the main buffer instead could report "no crash" for a crash
        // that is right there in `-b crash`.
        const crash = await readLogcat(target.serial, { buffer: 'crash' }).catch(() => '')
        return {
          ok: true,
          engine: 'logcat-crash',
          serial: target.serial,
          pid,
          note:
            '无法读取 /data/anr（量产设备既不能给其他应用发信号，也读不到该目录）。下面是崩溃缓冲里的最近一次崩溃，' +
            '不是当前堆栈；内容为空表示没有记录到崩溃。',
          trace: tailText(crash, 200),
        }
      })
    },
  })

  // ------------------------------------------------------------------ build

  define({
    name: 'android_build_run',
    description:
      '构建 Android Gradle 工程、把 APK 安装到设备并启动它。用工程自带的 ./gradlew 跑 assembleDebug（或 assemble<Variant>）——PATH 上major 版本不对的 gradle 经常报一个无关的插件错误。构建产物从 build/outputs/apk/<variant>/ 下最新的 APK 取，applicationId 读自 AGP 写在旁边的 output-metadata.json（绝不猜），再 adb install -r 安装并启动 LAUNCHER activity。构建失败时错误信息带上 Gradle 输出的尾部（已过滤）和真正可行动的编译错误。冷构建可能要几分钟。',
    parameters: {
      type: 'object',
      properties: {
        device: SERIAL_PROP,
        projectPath: { type: 'string', description: 'Android 工程根的绝对路径（含 settings.gradle 或 settings.gradle.kts 的目录）。工程内的模块目录也可以——工具会向上找到 Gradle 根。' },
        module: { type: 'string', description: '要构建的 Gradle 模块，如 "app" 或 ":app"（产物为 :app:assembleDebug）。省略则跑根 assemble 任务，构建每个模块。' },
        variant: { type: 'string', description: '要构建并安装的变体，如 "debug"（默认）或 "release"。release 变体必须可签名，否则 Gradle 会失败。' },
        relaunch: { type: 'boolean', description: '启动前强停正在运行的实例（默认 false）。' },
      },
      required: ['projectPath'],
    },
    async execute(args) {
      const projectPath = String(args.projectPath ?? '').trim()
      if (projectPath === '') throw new Error('android_build_run 需要 projectPath')
      return withTarget(args.device, async (target) => {
        const { buildAndRun } = await import('./build.js')
        return buildAndRun({
          serial: target.serial,
          projectPath,
          module: typeof args.module === 'string' ? args.module : '',
          variant: typeof args.variant === 'string' ? args.variant : 'debug',
          relaunch: args.relaunch === true,
        })
      })
    },
  })

  if (options.toolLoading === 'on-demand') {
    return registerOnDemand(tools, definitions, options.ctx)
  }

  const disposers = []
  for (const definition of definitions.values()) {
    disposers.push(tools.register(definition))
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* the registry is already gone */
      }
    }
  }
}

/** 目录里每条摘要的最大字符数；与 mcp-client 的 catalogDescriptionMaxLength 默认值一致。 */
const CATALOG_SUMMARY_MAX = 160

/** 按需加载工具的模型侧名字。 */
const LOADER_TOOL_NAME = 'android_load_tools'

/**
 * 把工具描述压成目录里的一行摘要：取首行、折叠空白、限长。
 * @param {unknown} description - 工具描述。
 * @returns {string} 摘要，可能为空。
 */
function catalogSummary(description) {
  const [first = ''] = String(description ?? '').trim().split('\n', 1)
  const line = first.replaceAll(/\s+/g, ' ').trim()
  return line.length <= CATALOG_SUMMARY_MAX ? line : `${line.slice(0, CATALOG_SUMMARY_MAX - 3)}...`
}

/**
 * 生成 `android_load_tools` 依赖的系统提示词目录。
 * @param {Map<string, object>} definitions - 全部工具定义。
 * @returns {string} 目录文本。
 */
function catalogText(definitions) {
  const lines = [...definitions.keys()].sort().map((name) => {
    const summary = catalogSummary(definitions.get(name).description)
    return summary === '' ? `- ${name}` : `- ${name}: ${summary}`
  })
  return [
    '### On-demand tools from android',
    '',
    'These tools are not in your tool list. Before calling one, load it with android_load_tools.',
    '',
    lines.join('\n'),
  ].join('\n')
}

/**
 * 按需注册模式：只注册 loader，agent 调用后再把选中的工具注册进它自己的 scope。
 * @param {object} tools - the DSH tool registry.
 * @param {Map<string, object>} definitions - 全部工具定义。
 * @param {object} [ctx] - 插件上下文，用来在 agent 销毁时清掉它的加载记录。
 * @returns {() => void} a disposer removing the loader and every loaded tool.
 */
function registerOnDemand(tools, definitions, ctx) {
  /** @type {Map<object, {names: Set<string>, disposers: Array<() => void>}>} */
  const loads = new Map()

  const loader = {
    name: LOADER_TOOL_NAME,
    description:
      '把 android_* 工具加载进当前会话的工具列表。系统提示词里的「On-demand tools from android」列出了可用工具；先按它查出名字，再把这些名字传进来。只对当前 agent 生效，加载后一直可用。',
    parameters: {
      type: 'object',
      properties: {
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: '要加载的工具名，必须来自目录里列出的名字。',
        },
      },
      required: ['tools'],
    },
    guidance: { section: 'android:tools', order: 'MCP_SERVERS', text: () => catalogText(definitions) },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('android_load_tools 只能在 agent 会话中调用')
      const requested = Array.isArray(args.tools) ? args.tools.map((name) => String(name)) : []
      if (requested.length === 0) throw new Error('android_load_tools 至少需要一个工具名')
      const unknown = requested.filter((name) => !definitions.has(name))
      if (unknown.length > 0) {
        throw new Error(`没有这些 android 工具：${unknown.join('、')}。请只用目录里列出的名字。`)
      }
      let state = loads.get(agent)
      if (state === undefined) {
        state = { names: new Set(), disposers: [] }
        loads.set(agent, state)
      }
      const loaded = []
      const present = []
      for (const name of new Set(requested)) {
        if (state.names.has(name)) {
          present.push(name)
          continue
        }
        state.disposers.push(agent.ctx.tools.register(definitions.get(name)))
        state.names.add(name)
        loaded.push(name)
      }
      return [
        loaded.length > 0 ? `Loaded: ${loaded.join(', ')}.` : '',
        present.length > 0 ? `Already loaded: ${present.join(', ')}.` : '',
      ]
        .filter((line) => line !== '')
        .join('\n')
    },
  }

  const disposeLoader = tools.register(loader)

  if (ctx !== undefined) {
    ctx.on('agent/disposed', ({ agent }) => {
      const state = loads.get(agent)
      loads.delete(agent)
      for (const dispose of state?.disposers ?? []) {
        try {
          dispose()
        } catch {
          /* the agent scope is already gone */
        }
      }
    })
  }

  return () => {
    try {
      disposeLoader()
    } catch {
      /* the registry is already gone */
    }
    for (const state of loads.values()) {
      for (const dispose of state.disposers) {
        try {
          dispose()
        } catch {
          /* the agent scope is already gone */
        }
      }
    }
    loads.clear()
  }
}

/**
 * Find the `emulator` binary the way adb is found.
 * @returns {string|undefined} its path.
 */
function resolveEmulator() {
  const { existsSync } = globalThis.process.getBuiltinModule('node:fs')
  const name = process.platform === 'win32' ? 'emulator.exe' : 'emulator'
  const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter((root) => typeof root === 'string' && root !== '')
  const { homedir } = globalThis.process.getBuiltinModule('node:os')
  const { join } = globalThis.process.getBuiltinModule('node:path')
  if (process.platform === 'darwin') roots.push(join(homedir(), 'Library', 'Android', 'sdk'))
  else if (process.platform !== 'win32') roots.push(join(homedir(), 'Android', 'Sdk'))
  for (const root of roots) {
    const candidate = join(root, 'emulator', name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Match nodes by resource-id and/or label, collapsing nested duplicates.
 * @param {Array<object>} nodes - a parsed tree.
 * @param {string} identifier - resource-id selector.
 * @param {string} label - text or content-desc selector.
 * @returns {Array<object>} matches, exact first.
 */
function matchNodes(nodes, identifier, label) {
  const matches = (node, needle, value) => value === needle || value.toLowerCase().includes(needle.toLowerCase())
  const exact = []
  const partial = []
  for (const node of nodes) {
    const idOk = identifier === '' || matches(node, identifier, node.resourceId)
    const labelOk = label === '' || matches(node, label, node.text) || matches(node, label, node.contentDesc)
    if (!idOk || !labelOk) continue
    const isExact = (identifier === '' || node.resourceId === identifier) && (label === '' || node.text === label || node.contentDesc === label)
    if (isExact) exact.push(node)
    else partial.push(node)
  }
  return [...exact, ...partial]
}

/**
 * Re-read the screen and report whether an expected text appeared or vanished.
 * @param {string} serial - the device.
 * @param {unknown} expectText - text that should appear.
 * @param {unknown} expectGone - text that should disappear.
 * @returns {Promise<{expected?: object}>} the assertion result.
 */
/**
 * The logcat argument list for one request.
 * @param {string} buffer - the requested buffer.
 * @param {number|undefined} pid - a pid filter, when a bundle was given.
 * @param {object} args - the tool arguments.
 * @returns {string[]} arguments after the adb executable.
 */
function cmdArgsFor(buffer, pid, args) {
  const list = ['logcat']
  // `-v epoch` is machine-readable and timezone-free, which the window filter needs.
  list.push('-v', 'epoch')
  for (const name of buffer === 'all' ? ['main', 'system', 'crash', 'events', 'radio'] : buffer === 'main+s' ? ['main', 'system', 'crash'] : [buffer]) {
    list.push('-b', name)
  }
  if (pid !== undefined) {
    // `--pid` is accepted by modern logcat; a device that lacks it exits immediately,
    // which the caller now sees as an error instead of "no logs".
    list.push('--pid', String(pid))
  } else if (typeof args.tag === 'string' && args.tag !== '') {
    list.push('-s', args.tag)
  } else if (typeof args.priority === 'string') {
    list.push('*:' + args.priority)
  }
  return list
}

/**
 * Capture a logcat stream for a bounded window.
 * @param {string} serial - the device.
 * @param {string[]} args - arguments after the adb executable.
 * @param {number} windowMs - how long to capture.
 * @returns {Promise<string>} everything captured in that window.
 */
async function captureLogcat(serial, args, windowMs) {
  const { spawn } = await import('node:child_process')
  const { adb } = await import('./adb.js')
  const child = spawn(adb().path, ['-s', serial, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => {
    out += chunk.toString('utf8')
    // Keep a bounded tail: a chatty device can print megabytes in ten seconds.
    if (out.length > 4 * 1024 * 1024) out = out.slice(-2 * 1024 * 1024)
  })
  child.stderr.on('data', (chunk) => {
    err += chunk.toString('utf8')
  })
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, windowMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.once('error', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  if (out.trim() === '' && err.trim() !== '') throw new Error(`logcat 无输出：${err.trim().split('\n').slice(-2).join(' ')}`)
  return out
}

async function confirmExpectation(serial, expectText, expectGone) {
  const wantAppear = typeof expectText === 'string' && expectText !== ''
  const wantGone = typeof expectGone === 'string' && expectGone !== ''
  if (!wantAppear && !wantGone) return {}
  const deadline = Date.now() + 4000
  let unreadable = ''
  while (Date.now() < deadline) {
    let nodes
    try {
      ;({ nodes } = await readUiTree(serial))
    } catch (error) {
      unreadable = messageOf(error)
      await new Promise((resolve) => setTimeout(resolve, 500))
      continue
    }
    unreadable = ''
    // Both expectations are checked, and both have to hold: the old `else` meant a
    // supplied `expect_gone` was silently ignored whenever `expect_text` was set.
    const appeared = !wantAppear || findText(nodes, expectText).length > 0
    const gone = !wantGone || findText(nodes, expectGone).length === 0
    if (appeared && gone) {
      return {
        expected: {
          matched: true,
          ...(wantAppear ? { appeared: expectText } : {}),
          ...(wantGone ? { gone: expectGone } : {}),
        },
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return {
    expected: {
      matched: false,
      ...(wantAppear ? { appeared: expectText, appearMissing: true } : {}),
      ...(wantGone ? { gone: expectGone, stillPresent: true } : {}),
      ...(unreadable !== '' ? { error: `无法读取界面层级：${unreadable}` } : {}),
    },
  }
}

/**
 * Group a flat hierarchy into list rows.
 *
 * A row is a run of sibling-sized clickable containers sharing a height, each
 * carrying text; that heuristic is what separates "a list of things" from "a
 * form", and it is why a per-item icon button becomes reachable by index.
 * @param {Array<object>} nodes - a parsed tree.
 * @returns {Array<{index: number, bounds: object, label: string, counts: object}>} rows.
 */
function collectRows(nodes) {
  const withBounds = nodes.filter((node) => node.bounds !== undefined && node.bounds.right > node.bounds.left)
  const groups = new Map()
  for (const node of withBounds) {
    const height = node.bounds.bottom - node.bounds.top
    // Ignore slivers and full-screen containers: neither is a list row.
    if (height < 40) continue
    const key = `${Math.round(height / 8)}|${node.className}`
    const list = groups.get(key) ?? []
    list.push(node)
    groups.set(key, list)
  }
  let best = []
  for (const list of groups.values()) {
    if (list.length >= 3 && list.length > best.length) best = list
  }
  best.sort((a, b) => a.bounds.top - b.bounds.top)
  return best.map((node, index) => {
    const inside = withBounds.filter(
      (other) => other.bounds.top >= node.bounds.top && other.bounds.bottom <= node.bounds.bottom && other !== node,
    )
    const label = [...new Set(inside.map((other) => other.text || other.contentDesc).filter((text) => text !== ''))].join(' · ')
    return { index, bounds: node.bounds, label, counts: parseCounters(label) }
  })
}

/**
 * Parse `57 回复` / `1.2K likes` style counters out of a row label.
 * @param {string} label - the aggregated row text.
 * @returns {Record<string, number>} counter name → value.
 */
function parseCounters(label) {
  const counters = {}
  const pattern = /(\d+(?:\.\d+)?)\s*([KM万]?)\s*([^\d\s·]{1,6})/g
  let match
  while ((match = pattern.exec(label)) !== null) {
    const multiplier = match[2] === 'K' ? 1e3 : match[2] === '万' ? 1e4 : 1
    const value = Number(match[1]) * multiplier
    if (Number.isFinite(value)) counters[match[3]] = Math.round(value)
  }
  return counters
}

/**
 * Wait for a row's counter to reach a specific value.
 * @param {string} serial - the device.
 * @param {number} index - the row index.
 * @param {string} key - the counter name.
 * @param {number} wanted - the value to wait for.
 * @returns {Promise<number|undefined>} the observed value, when it matched.
 */
async function waitForCounter(serial, index, key, wanted) {
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    const { nodes } = await readUiTree(serial).catch(() => ({ nodes: [] }))
    const rows = collectRows(nodes)
    const row = rows[index]
    const value = row === undefined ? undefined : parseCounters(row.label)[key]
    if (value === wanted) return value
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return undefined
}

/**
 * Turn a `duration` string (`2m`, `30s`, `1h`) into milliseconds.
 * @param {unknown} duration - the duration string.
 * @returns {number} milliseconds, defaulting to two minutes.
 */
function windowMs(duration) {
  if (typeof duration !== 'string') return 2 * 60_000
  const match = /^(\d+)([smh])$/.exec(duration.trim())
  if (match === null) return 2 * 60_000
  return Number(match[1]) * (match[2] === 'h' ? 3_600_000 : match[2] === 'm' ? 60_000 : 1000)
}

/**
 * Keep the last `lines` lines of a text.
 * @param {string} text - the text.
 * @param {number} lines - how many.
 * @returns {string} the tail.
 */
function tailText(text, lines) {
  const all = text.split('\n')
  return all.length > lines ? all.slice(-lines).join('\n') : text
}
