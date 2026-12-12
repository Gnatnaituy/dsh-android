/**
 * Finding and driving `adb`.
 *
 * Everything this plugin does to a device goes through adb, so the whole
 * feature set hinges on locating one binary and keeping its calls cheap. Two
 * rules follow from that:
 *
 *   - resolution runs once and caches, in the documented order
 *     (`$ADB` → `PATH` → the SDK's `platform-tools`), because a plugin that
 *     shells out to `which adb` on every tap would spend more time locating the
 *     tool than using it;
 *   - a missing adb is a *reported* state, never a thrown one at load time. The
 *     plugin still registers every tool and the panel still opens; each thing
 *     that needs a device then explains what is missing, which is far more
 *     useful than a bundle that silently fails to load.
 *
 * @module dsh-android/adb
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Per-call ceiling for an ordinary one-shot command. */
const CALL_TIMEOUT_MS = 30_000
/** Ceiling for commands that legitimately take longer (builds, boot waits). */
export const LONG_TIMEOUT_MS = 15 * 60_000
/** How much stdout a one-shot call may accumulate before it is cut off. */
const MAX_STDOUT_BYTES = 24 * 1024 * 1024
/** How much stderr is kept for diagnostics. */
const MAX_STDERR_BYTES = 64 * 1024

/**
 * The per-OS default SDK roots, checked only when `PATH` has no adb.
 * @returns {string[]} candidate `platform-tools` directories.
 */
function sdkCandidates() {
  const list = []
  const home = homedir()
  if (process.platform === 'darwin') {
    list.push(join(home, 'Library', 'Android', 'sdk'))
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) list.push(join(localAppData, 'Android', 'Sdk'))
    list.push(join(home, 'AppData', 'Local', 'Android', 'Sdk'))
  } else {
    list.push(join(home, 'Android', 'Sdk'))
    list.push('/usr/lib/android-sdk')
  }
  return list.map((root) => join(root, 'platform-tools'))
}

/**
 * Resolve the adb executable once.
 *
 * Order is fixed and documented in the README: an explicit `ADB` wins (the only
 * way to point at a non-default install, and what CI sets), then whatever the
 * user's shell would find, then the conventional SDK locations. A candidate is
 * only accepted when it actually exists, so a stale `ADB` never masks a working
 * install behind an ENOENT on first use.
 * @returns {{path: string, source: string}|undefined} the resolved binary.
 */
export function resolveAdb() {
  const explicit = process.env.ADB?.trim()
  if (explicit !== undefined && explicit !== '') {
    // An explicit override is trusted even when stat fails (it may live behind a
    // path this process cannot resolve, e.g. a wrapper on a network mount).
    return { path: explicit, source: 'ADB' }
  }
  for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir.trim() === '') continue
    for (const name of process.platform === 'win32' ? ['adb.exe', 'adb'] : ['adb']) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return { path: candidate, source: 'PATH' }
    }
  }
  const roots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(
    (root) => typeof root === 'string' && root.trim() !== '',
  )
  for (const root of roots) {
    const candidate = join(root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
    if (existsSync(candidate)) return { path: candidate, source: root === process.env.ANDROID_HOME ? 'ANDROID_HOME' : 'ANDROID_SDK_ROOT' }
  }
  for (const dir of sdkCandidates()) {
    const candidate = join(dir, process.platform === 'win32' ? 'adb.exe' : 'adb')
    if (existsSync(candidate)) return { path: candidate, source: 'sdk-default' }
  }
  return undefined
}

/** Cached resolution, computed on first use. */
let cached = null

/**
 * The resolved adb, or an error explaining how to install one. Caching a
 * *failure* would be wrong — a user can install platform-tools and retry — so
 * only a success is remembered.
 * @returns {{path: string, source: string}} the binary to run.
 * @throws when no adb can be found anywhere.
 */
export function adb() {
  if (cached === null) {
    const found = resolveAdb()
    if (found === undefined) {
      throw new Error(
        '未找到 adb。请安装 Android platform-tools（sdkmanager "platform-tools"，或 brew install --cask android-platform-tools），' +
          '并把 platform-tools 放进 PATH，或用环境变量 ADB 指向 adb 可执行文件。',
      )
    }
    cached = found
  }
  return cached
}

/**
 * Forget the cached resolution, so the next call re-probes. Called when a call
 * fails with ENOENT, which means the binary moved out from under us.
 */
export function invalidateAdb() {
  cached = null
}

/**
 * Collect a child's pipes into buffers, enforcing the size ceilings.
 * @param {import('node:child_process').ChildProcess} child - the running child.
 * @returns {Promise<{stdout: Buffer, stderr: string}>} its output.
 */
function collect(child) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const out = []
    let outBytes = 0
    let err = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    child.stdout?.on('data', (chunk) => {
      outBytes += chunk.length
      if (outBytes > MAX_STDOUT_BYTES) {
        child.kill('SIGKILL')
        finish(reject, new Error(`adb 输出超过 ${Math.round(MAX_STDOUT_BYTES / 1024 / 1024)} MB，已中断`))
        return
      }
      out.push(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (err.length < MAX_STDERR_BYTES) err += chunk.toString('utf8')
    })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => finish(resolve, { code: code ?? 0, stdout: Buffer.concat(out), stderr: err }))
  })
}

/**
 * Run one adb command and return its raw result.
 *
 * The command is spawned without a shell, so arguments carrying spaces, quotes
 * or `$` reach the device verbatim — which matters for `input text`, the one
 * place user text is passed through.
 * @param {string[]} args - arguments after the executable.
 * @param {object} [options] - execution options.
 * @param {string} [options.serial] - device serial (`-s`).
 * @param {number} [options.timeoutMs] - ceiling for the whole call.
 * @param {string} [options.input] - data written to stdin (pipe mode).
 * @returns {Promise<{code: number, stdout: Buffer, stderr: string, ms: number}>} the result.
 */
export function runAdb(args, options = {}) {
  const binary = adb()
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS
  const full = options.serial !== undefined && options.serial !== '' ? ['-s', options.serial, ...args] : args
  const started = Date.now()
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(binary.path, full, { stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    if (options.input !== undefined) {
      child.stdin.end(options.input)
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    collect(child).then(
      (result) => {
        clearTimeout(timer)
        if (timedOut) {
          reject(new Error(`adb 超时（${Math.round(timeoutMs / 1000)}s）：adb ${full.join(' ')}`))
          return
        }
        resolve({ ...result, ms: Date.now() - started })
      },
      (error) => {
        clearTimeout(timer)
        // A vanished binary is a configuration drift; re-probe next time.
        if (error && error.code === 'ENOENT') invalidateAdb()
        reject(error)
      },
    )
  })
}

/**
 * Run one adb command and insist it succeeded.
 * @param {string[]} args - arguments after the executable.
 * @param {object} [options] - as {@link runAdb}.
 * @returns {Promise<Buffer>} stdout, when the exit code was zero.
 * @throws with adb's own stderr when it was not.
 */
export async function adbOrThrow(args, options = {}) {
  const result = await runAdb(args, options)
  if (result.code !== 0) {
    const message = result.stderr.trim() || result.stdout.toString('utf8').trim() || `退出码 ${result.code}`
    throw new Error(`adb ${args.join(' ')} 失败：${message}`)
  }
  return result.stdout
}

/**
 * Run one adb command and return stdout as text.
 * @param {string[]} args - arguments after the executable.
 * @param {object} [options] - as {@link runAdb}.
 * @returns {Promise<string>} trimmed stdout.
 */
export async function adbText(args, options = {}) {
  return (await adbOrThrow(args, options)).toString('utf8').trim()
}

/**
 * Run a shell command *on the device* and return stdout as text.
 * @param {string} serial - the device.
 * @param {string} command - the device-side shell command.
 * @param {object} [options] - as {@link runAdb}.
 * @returns {Promise<string>} trimmed stdout.
 */
export async function deviceText(serial, command, options = {}) {
  return (await adbOrThrow(['shell', command], { serial, ...options })).toString('utf8').trim()
}

/**
 * Run a shell command on the device, tolerating a non-zero exit (many probe
 * commands exit non-zero to mean "absent").
 * @param {string} serial - the device.
 * @param {string} command - the device-side shell command.
 * @param {object} [options] - as {@link runAdb}.
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} the outcome.
 */
export async function deviceTry(serial, command, options = {}) {
  const result = await runAdb(['shell', command], { serial, ...options })
  return { stdout: result.stdout.toString('utf8'), stderr: result.stderr, code: result.code }
}

/**
 * Check whether adb itself is usable, without touching any device.
 * @returns {Promise<{ok: boolean, path?: string, source?: string, version?: string, error?: string}>} the probe.
 */
export async function probeAdb() {
  const found = resolveAdb()
  if (found === undefined) {
    return { ok: false, error: '未找到 adb（PATH、ADB 环境变量、ANDROID_HOME 与默认 SDK 目录中都没有）' }
  }
  try {
    const stdout = await adbOrThrow(['version'], { timeoutMs: 10_000 })
    const version = /version\s+([0-9][\w.-]*)/i.exec(stdout.toString('utf8'))?.[1] ?? ''
    return { ok: true, path: found.path, source: found.source, version }
  } catch (error) {
    return { ok: false, path: found.path, source: found.source, error: String(error && error.message ? error.message : error) }
  }
}
