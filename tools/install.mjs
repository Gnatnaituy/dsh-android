#!/usr/bin/env node
/**
 * Install this plugin into the running DSH profile.
 *
 * Deliberately not `dsh plugin add`: that re-resolves the whole profile over the
 * network. This does the three things the profile actually needs, in place and
 * idempotently:
 *
 *   1. link the package into the profile's `node_modules`;
 *   2. list it in `dependencies` and `dsh.profile.bundles`;
 *   3. retire any other plugin that registers the same `android_*` tool names —
 *      the tool registry refuses a duplicate name, so two such bundles cannot
 *      both be mounted.
 *
 * Usage: node tools/install.mjs [--profile <dir>] [--copy] [--dry-run] [--uninstall]
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  cpSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const PACKAGE_NAME = 'dsh-android'
/** Bundles that register the same tools; mounting both would throw. */
const RIVALS = ['@zseven-w/dsh-android']

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const option = (name, fallback) => {
  const at = argv.indexOf(name)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
}

/**
 * Find the profile to install into.
 * @returns {string|undefined} its directory.
 */
function locateProfile() {
  const explicit = option('--profile', process.env.DSH_PROFILE_DIR)
  const candidates = []
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(resolve(explicit.trim()))
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  candidates.push(join(home, 'profiles', 'desktop'), join(home, 'profiles', 'web'))
  return candidates.find((dir) => existsSync(join(dir, 'package.json')))
}

const profileDir = locateProfile()
if (profileDir === undefined) {
  console.error('找不到 DSH profile。请先启动一次 DSH，或用 --profile 指定 profile 目录。')
  process.exit(1)
}

const dryRun = flag('--dry-run')
const copy = flag('--copy')
const uninstall = flag('--uninstall')
const manifestPath = join(profileDir, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const target = join(profileDir, 'node_modules', PACKAGE_NAME)

console.log(`profile: ${profileDir}`)
console.log(`${uninstall ? '卸载' : '安装'}: ${PACKAGE_NAME}${dryRun ? '（演练）' : ''}`)

/**
 * Write the profile manifest atomically.
 * @param {object} next - the new manifest.
 */
function writeManifest(next) {
  if (dryRun) return
  // Rename over the original so a crash mid-write cannot leave a truncated
  // package.json — the profile would not boot at all.
  const temp = `${manifestPath}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(temp, manifestPath)
}

if (uninstall) {
  manifest.dependencies = manifest.dependencies ?? {}
  delete manifest.dependencies[PACKAGE_NAME]
  const bundles = manifest.dsh?.profile?.bundles
  if (Array.isArray(bundles)) {
    manifest.dsh.profile.bundles = bundles.filter((name) => name !== PACKAGE_NAME)
  }
  writeManifest(manifest)
  if (existsSync(target) || existsSync(`${target}`)) {
    if (!dryRun) rmSync(target, { recursive: true, force: true })
  }
  console.log('已卸载。重启 DSH 或刷新页面后生效。')
  process.exit(0)
}

// 1) Link (or copy) the package into the profile.
if (!dryRun) {
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  const existing = existsSync(target) ? lstatSync(target) : undefined
  if (existing !== undefined && existing.isSymbolicLink()) rmSync(target, { force: true })
  else if (existing !== undefined) rmSync(target, { recursive: true, force: true })
  if (copy) cpSync(projectRoot, target, { recursive: true, dereference: true })
  else symlinkSync(projectRoot, target, 'dir')
  console.log(`  ${copy ? '已复制到' : '已链接'} ${target}`)
}

// 2) Declare it in the manifest and in the bundle list.
manifest.dependencies = manifest.dependencies ?? {}
manifest.dependencies[PACKAGE_NAME] = copy ? `file:${target}` : `link:${projectRoot}`
manifest.dsh = manifest.dsh ?? {}
manifest.dsh.profile = manifest.dsh.profile ?? {}
const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : []
if (!bundles.includes(PACKAGE_NAME)) {
  // Keep UI bundles grouped near the end, after the web app.
  const anchor = bundles.indexOf('@deepseek-ai/dsh-web-app')
  if (anchor >= 0) bundles.splice(anchor + 1, 0, PACKAGE_NAME)
  else bundles.push(PACKAGE_NAME)
}
manifest.dsh.profile.bundles = bundles

// 3) Retire rivals that would collide on the android_* tool names.
for (const rival of RIVALS) {
  if (rival === PACKAGE_NAME) continue
  const listed = bundles.includes(rival)
  const installed = existsSync(join(profileDir, 'node_modules', rival))
  if (!listed && !installed) continue
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== rival)
  if (manifest.dependencies[rival] !== undefined) delete manifest.dependencies[rival]
  console.log(`  已停用同类插件 ${rival}（它注册同名的 android_* 工具，不能同时挂载）`)
}

writeManifest(manifest)
console.log(`bundles: ${manifest.dsh.profile.bundles.slice(-4).join(', ')}`)
console.log('完成。DSH 会热重载 profile 的 bundles 列表与补丁，无需重启；若面板未出现，刷新一次页面。')
