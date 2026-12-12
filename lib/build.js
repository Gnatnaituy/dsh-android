/**
 * Building a Gradle project, installing its APK, and starting it.
 *
 * The rules here come from getting this wrong in practice rather than from
 * theory:
 *
 *   - **Use the project's own wrapper.** A `gradle` from `PATH` of a different
 *     major version fails with an unrelated plugin error, which sends people
 *     looking in the wrong place. `./gradlew` is the version the project pins.
 *   - **Read the applicationId, never infer it.** AGP writes
 *     `output-metadata.json` next to the APK with the real id; a module name is
 *     not a package name (`:app` can be `com.example.thing`).
 *   - **Report the compiler errors, not the log tail.** A failed build is
 *     overwhelmingly one or two `error:` lines buried in hundreds of progress
 *     lines.
 *
 * @module dsh-android/build
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { runAdb } from './adb.js'

/** How much Gradle output is kept for diagnostics. */
const TAIL_CHARS = 12_000

/**
 * Walk up from a path to the directory holding `settings.gradle(.kts)`.
 * @param {string} start - a project or module directory.
 * @returns {string|undefined} the Gradle root.
 */
export function findGradleRoot(start) {
  let dir = resolve(start)
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(dir, 'settings.gradle')) || existsSync(join(dir, 'settings.gradle.kts'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * Collect every file below a directory, depth-limited.
 * @param {string} root - the directory.
 * @param {number} [maxDepth] - recursion limit.
 * @returns {string[]} file paths.
 */
function walk(root, maxDepth = 6) {
  const found = []
  const visit = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        visit(path, depth + 1)
      } else if (entry.isFile()) {
        found.push(path)
      }
    }
  }
  visit(root, 0)
  return found
}

/**
 * Find the newest APK for a variant and the applicationId AGP recorded for it.
 * @param {string} projectRoot - the Gradle root.
 * @param {string} module - module path without the leading colon, or `''`.
 * @param {string} variant - e.g. `debug`.
 * @returns {{apk: string, applicationId: string}|undefined} the artifact.
 */
export function findApk(projectRoot, module, variant) {
  const scope = module === '' ? projectRoot : join(projectRoot, module)
  const apkRoot = join('build', 'outputs', 'apk')
  const candidates = walk(scope)
    .filter((path) => path.includes(apkRoot))
    .filter((path) => path.endsWith('.apk') && !path.includes('androidTest'))
  if (candidates.length === 0) return undefined
  // AGP writes `output-metadata.json` next to the APK and names the variant there, so
  // that file — not a guessed directory layout — decides. A flavored build puts the
  // APK under `apk/<flavor>/<buildType>/`, which no `apk/debug` pattern matches, and
  // a root build can span several modules with different applicationIds.
  const described = candidates
    .map((apk) => {
      const metadataPath = join(dirname(apk), 'output-metadata.json')
      let variantName = ''
      let applicationId = ''
      let versionName = ''
      if (existsSync(metadataPath)) {
        try {
          const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'))
          const elements = Array.isArray(metadata.elements) ? metadata.elements : []
          const element = elements.find((item) => item.outputFile === basename(apk)) ?? elements[0]
          if (element !== undefined) {
            if (typeof element.variantName === 'string') variantName = element.variantName
            if (typeof element.applicationId === 'string') applicationId = element.applicationId
            if (typeof element.versionName === 'string') versionName = element.versionName
          }
        } catch {
          /* a malformed metadata file is not fatal */
        }
      }
      return { apk, variantName, applicationId, versionName, at: statSync(apk).mtimeMs }
    })
    .sort((a, b) => b.at - a.at)
  /** Several modules can produce the same variant; different apps must not be guessed. */
  const pick = (matches) => {
    if (matches.length === 0) return undefined
    const ids = new Set(matches.map((item) => item.applicationId).filter((id) => id !== ''))
    if (ids.size > 1) {
      return {
        ambiguous: true,
        candidates: matches.slice(0, 10).map((item) => ({ apk: item.apk, applicationId: item.applicationId })),
      }
    }
    const chosen = matches[0]
    return { apk: chosen.apk, applicationId: chosen.applicationId, versionName: chosen.versionName }
  }
  const exact = pick(described.filter((item) => item.variantName === variant))
  if (exact !== undefined) return exact
  // A flavor's build type is the suffix (`paidDebug` ends with `Debug`), which is what
  // `variant: "debug"` or `"release"` means when the caller did not name the flavor.
  const suffix = pick(described.filter((item) => item.variantName.toLowerCase().endsWith(variant.toLowerCase())))
  if (suffix !== undefined) return suffix
  // No metadata at all (older AGP, or a hand-built tree): fall back to the newest APK,
  // but refuse to pick between different applications.
  const ids = new Set(described.map((item) => item.applicationId).filter((id) => id !== ''))
  if (ids.size > 1) return { ambiguous: true, candidates: described.slice(0, 10).map((item) => ({ apk: item.apk, applicationId: item.applicationId })) }
  const newest = described[0]
  return { apk: newest.apk, applicationId: newest.applicationId, versionName: newest.versionName }
}

/**
 * Pull the actionable lines out of Gradle output.
 * @param {string} text - the accumulated stdout and stderr.
 * @returns {string} the lines worth showing.
 */
export function actionableTail(text) {
  const lines = text.split('\n')
  // Compiler and task failures, kept in order, then the plain tail as context.
  const errors = lines.filter((line) => /^\s*(e:|error:|FAILURE:|Caused by:|\* What went wrong|\* Try:|\* Where:)/.test(line))
  const useful = errors.length > 0 ? errors.join('\n') : ''
  const tail = text.slice(-TAIL_CHARS)
  return useful === '' ? tail : `${useful}\n\n--- Gradle 输出尾部 ---\n${tail}`
}

/**
 * Run a command to completion, streaming nothing but collecting everything.
 * @param {string} command - executable.
 * @param {string[]} args - arguments.
 * @param {string} cwd - working directory.
 * @param {number} timeoutMs - ceiling.
 * @returns {Promise<{code: number, text: string}>} the outcome.
 */
function runToEnd(command, args, cwd, timeoutMs) {
  return new Promise((resolveRun) => {
    let child
    try {
      child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } })
    } catch (error) {
      resolveRun({ code: -1, text: String(error && error.message ? error.message : error) })
      return
    }
    let text = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      text += '\n[构建超时，已终止]'
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      text += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      text += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolveRun({ code: -1, text: text + String(error && error.message ? error.message : error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveRun({ code: code ?? -1, text })
    })
  })
}

/**
 * Build, install and launch a project on one device.
 * @param {object} options - build options.
 * @param {string} options.serial - the target device.
 * @param {string} options.projectPath - a project or module directory.
 * @param {string} [options.module] - module to assemble.
 * @param {string} [options.variant] - `debug` by default.
 * @param {boolean} [options.relaunch] - force-stop before launching.
 * @returns {Promise<object>} the outcome.
 */
export async function buildAndRun(options) {
  const root = findGradleRoot(options.projectPath)
  if (root === undefined) {
    throw new Error(
      `在 ${options.projectPath} 及其上层没有找到 settings.gradle(.kts)。请传 Android 工程根目录（含 settings.gradle 的目录），或工程内的模块目录。`,
    )
  }
  const variant = (options.variant ?? 'debug').trim() || 'debug'
  const module = (options.module ?? '').trim()
  const task = module === '' ? `assemble${capitalize(variant)}` : `${module.startsWith(':') ? module : `:${module}`}:assemble${capitalize(variant)}`
  const wrapper = join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  const hasWrapper = existsSync(wrapper)
  const command = hasWrapper ? wrapper : process.platform === 'win32' ? 'gradle.bat' : 'gradle'
  if (!hasWrapper) {
    // Not fatal: a machine may only have `gradle`. It is worth saying, though,
    // because this is the usual cause of an unrelated-looking plugin error.
    const probe = await runToEnd(command, ['--version'], root, 20_000)
    if (probe.code !== 0) {
      throw new Error(
        `工程 ${root} 没有 ./gradlew，且 PATH 上也没有可用的 gradle。请用 Android Studio 或 \`gradle wrapper\` 生成 wrapper 后重试。`,
      )
    }
  }
  const build = await runToEnd(command, [task, '--console=plain', '--no-daemon'], root, 15 * 60_000)
  if (build.code !== 0) {
    throw new Error(`构建失败（${task}，退出码 ${build.code}）：\n${actionableTail(build.text)}`)
  }
  // The module directory for the APK lookup: `:app` → `app`.
  // `:feature:app` names a nested module: Gradle colons are directory separators.
  const moduleDir = module === '' ? '' : module.replace(/^:/, '').split(':').join('/')
  const artifact = findApk(root, moduleDir, variant)
  if (artifact === undefined) {
    throw new Error(`构建成功但没找到 APK（${variant}）。任务：${task}。如果工程使用了 product flavor，请把 variant 传成完整名，例如 "paidDebug"。`)
  }
  if (artifact.ambiguous === true) {
    const listed = artifact.candidates.map((item) => `  ${item.applicationId || '(未知)'} → ${item.apk}`).join('\n')
    throw new Error(
      `构建成功，但工程里有多个应用模块产生了 APK，无法确定该装哪个。请用 module 指定模块（例如 module:"app"）。候选：\n${listed}`,
    )
  }
  const install = await runAdb(['install', '-r', artifact.apk], { serial: options.serial, timeoutMs: 5 * 60_000 })
  const installText = install.stdout.toString('utf8') + install.stderr
  if (install.code !== 0 || !/Success/i.test(installText)) {
    throw new Error(`安装失败：${installText.trim() || `退出码 ${install.code}`}`)
  }
  if (artifact.applicationId === '') {
    return {
      ok: true,
      serial: options.serial,
      apk: artifact.apk,
      applicationId: '',
      launched: false,
      message: 'APK 已安装，但没有读到时 applicationId（output-metadata.json 缺失），未启动。可用 android_launch_app 手动启动。',
    }
  }
  if (options.relaunch === true) {
    await runAdb(['shell', 'am', 'force-stop', artifact.applicationId], { serial: options.serial, timeoutMs: 15_000 })
  }
  const launch = await runAdb(
    ['shell', 'monkey', '-p', artifact.applicationId, '-c', 'android.intent.category.LAUNCHER', '1'],
    { serial: options.serial, timeoutMs: 30_000 },
  )
  const launchText = launch.stdout.toString('utf8') + launch.stderr
  const launched = launch.code === 0 && !/No activities found|monkey aborted/i.test(launchText)
  return {
    ok: true,
    serial: options.serial,
    task,
    apk: artifact.apk,
    applicationId: artifact.applicationId,
    launched,
    message: launched
      ? `已构建、安装并启动 ${artifact.applicationId}`
      : `已构建并安装 ${artifact.applicationId}，但启动失败：${launchText.trim().split('\n').slice(-3).join(' ')}`,
  }
}

/**
 * @param {string} text - a variant name.
 * @returns {string} it with a leading capital.
 */
function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
