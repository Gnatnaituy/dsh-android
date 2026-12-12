#!/usr/bin/env node
/**
 * Rebuild the device-side touch injector dex.
 *
 * The plugin ships a prebuilt dex so it works with no toolchain installed. This
 * regenerates it from `resources/injector/Injector.java` when the source changes.
 *
 * Needs a JDK (`javac`) and the Android SDK's `d8` plus an `android.jar`. The dex
 * targets API 21 and is version independent: it reaches the input service through
 * reflection, the same way the `input` command does, so one dex serves every
 * Android release.
 *
 * Usage: node tools/build-injector.mjs [--check]
 *   --check  rebuild into a temp directory and fail if the shipped dex differs.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, cpSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'resources', 'injector', 'Injector.java')
const shipped = join(root, 'resources', 'injector', 'injector.dex')
const checkOnly = process.argv.includes('--check')

/** Locate the SDK root from the environment or the platform default. */
function sdkRoot() {
  const candidates = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT]
  if (process.platform === 'darwin') candidates.push(join(process.env.HOME ?? '', 'Library', 'Android', 'sdk'))
  else if (process.platform === 'win32') candidates.push(join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk'))
  else candidates.push(join(process.env.HOME ?? '', 'Android', 'Sdk'))
  return candidates.find((dir) => typeof dir === 'string' && dir !== '' && existsSync(dir))
}

/** Newest entry in a versioned SDK subdirectory. */
function newestVersion(root, name, pick) {
  if (root === undefined) return undefined
  const dir = join(root, name)
  if (!existsSync(dir)) return undefined
  const entries = execFileSync('ls', [dir], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  const usable = pick === undefined ? entries : entries.filter(pick)
  usable.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return usable.length === 0 ? undefined : join(dir, usable.at(-1))
}

const sdk = sdkRoot()
const androidJar = sdk === undefined ? undefined : (newestVersion(sdk, 'platforms', (name) => /^android-\d+$/.test(name)) ?? '')
const d8 = sdk === undefined ? undefined : newestVersion(sdk, 'build-tools', (name) => existsSync(join(sdk, 'build-tools', name, 'd8')))
if (androidJar === undefined || androidJar === '') {
  console.error('找不到 android.jar：请安装 Android SDK platform')
  process.exit(1)
}
if (d8 === undefined) {
  console.error('找不到 d8：请安装 Android SDK build-tools')
  process.exit(1)
}

const work = mkdtempSync(join(tmpdir(), 'dsh-injector-'))
try {
  const classes = join(work, 'classes')
  const out = join(work, 'dex')
  mkdirSync(classes, { recursive: true })
  mkdirSync(out, { recursive: true })
  execFileSync('javac', ['-source', '8', '-target', '8', '-nowarn', '-classpath', join(androidJar, 'android.jar'), '-d', classes, source], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  execFileSync(join(d8, 'd8'), ['--release', '--min-api', '21', '--lib', join(androidJar, 'android.jar'), '--output', out, join(classes, 'dsh', 'Injector.class')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const built = join(out, 'classes.dex')
  if (checkOnly) {
    const same = existsSync(shipped) && readFileSync(built).equals(readFileSync(shipped))
    console.log(same ? 'injector dex is up to date' : 'injector dex is STALE — run node tools/build-injector.mjs')
    process.exit(same ? 0 : 1)
  }
  cpSync(built, shipped)
  console.log(`rebuilt ${shipped} (${readFileSync(shipped).length} bytes)`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
