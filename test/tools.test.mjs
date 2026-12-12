/**
 * Behaviour of the pieces the agent tools are built from.
 *
 * Two classes of defect this covers, both found by review:
 *   - `findApk` guessed the APK directory layout, so a flavored build (`apk/paid/debug/`)
 *     built fine and then failed with "构建成功但没找到 APK". AGP's
 *     `output-metadata.json` names the variant; that is what decides.
 *   - `input text` and `input keyevent` receive caller text through the device's own
 *     shell, so quoting and keycode validation are a security boundary, not cosmetics.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findApk } from '../lib/build.js'
import { prepareInputText, resolveKeycode, shellQuoteText } from '../lib/device-ops.js'
import { execFileSync } from 'node:child_process'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

// ---------------------------------------------------------------- APK lookup
const roots = []
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-android-build-'))
  roots.push(dir)
  return dir
}
const metadata = (variantName, applicationId, outputFile) =>
  JSON.stringify({ version: 3, artifactType: { type: 'APK', kind: 'Directory' }, elements: [{ type: 'SINGLE', variantName, applicationId, outputFile }] })
const putApk = (root, relativeApk, variantName, applicationId) => {
  const apk = join(root, relativeApk)
  mkdirSync(join(apk, '..'), { recursive: true })
  writeFileSync(apk, 'apk')
  writeFileSync(join(apk, '..', 'output-metadata.json'), metadata(variantName, applicationId, relativeApk.split('/').pop()))
}

// A flavored build writes apk/<flavor>/<buildType>/ — a path no `apk/debug` pattern matches.
const flavoredRoot = makeRoot()
putApk(flavoredRoot, 'app/build/outputs/apk/paid/debug/app-paid-debug.apk', 'paidDebug', 'com.example.paid')
const flavored = findApk(flavoredRoot, 'app', 'paidDebug')
check(flavored !== undefined && flavored.applicationId === 'com.example.paid', `a flavored variant is found by its metadata (${flavored?.applicationId})`)
const byBuildType = findApk(flavoredRoot, 'app', 'debug')
check(byBuildType !== undefined && byBuildType.applicationId === 'com.example.paid', '"debug" finds the build type inside the only flavor')

// Two flavors of one module are different applications; "debug" must not pick one.
const bothFlavors = makeRoot()
putApk(bothFlavors, 'app/build/outputs/apk/paid/debug/app-paid-debug.apk', 'paidDebug', 'com.example.paid')
putApk(bothFlavors, 'app/build/outputs/apk/free/debug/app-free-debug.apk', 'freeDebug', 'com.example.free')
const flavorAmbiguity = findApk(bothFlavors, 'app', 'debug')
check(flavorAmbiguity !== undefined && flavorAmbiguity.ambiguous === true, 'two flavors are reported as ambiguous, not silently picked')

// A nested module: `:feature:app` is feature/app on disk.
const nestedRoot = makeRoot()
putApk(nestedRoot, 'feature/app/build/outputs/apk/debug/app-debug.apk', 'debug', 'com.example.feature')
const nested = findApk(nestedRoot, 'feature/app', 'debug')
check(nested !== undefined && nested.applicationId === 'com.example.feature', 'a nested module is looked up at its directory path')

// Two application modules at the root with the same variant: refuse to guess.
const twoApps = makeRoot()
putApk(twoApps, 'a/build/outputs/apk/debug/a.apk', 'debug', 'com.example.a')
putApk(twoApps, 'b/build/outputs/apk/debug/b.apk', 'debug', 'com.example.b')
const ambiguous = findApk(twoApps, '', 'debug')
check(ambiguous !== undefined && ambiguous.ambiguous === true, 'two application modules are reported as ambiguous, not silently picked')

// No metadata at all (older AGP): the newest APK is used.
const legacy = makeRoot()
mkdirSync(join(legacy, 'app/build/outputs/apk/debug'), { recursive: true })
writeFileSync(join(legacy, 'app/build/outputs/apk/debug/app-debug.apk'), 'apk')
const legacyFound = findApk(legacy, 'app', 'debug')
check(legacyFound !== undefined && legacyFound.applicationId === '', 'an APK without metadata is still found (applicationId reported empty)')

for (const root of roots) rmSync(root, { recursive: true, force: true })

// ------------------------------------------------------- device-shell quoting
check(shellQuoteText('a;id') === "a';'id", 'a semicolon is quoted')
check(shellQuoteText("it's") === "it\\'s", 'an apostrophe is escaped outside quotes')
check(prepareInputText('50%') === "50'%'", 'a percent sign is left literal, not doubled')

let refused = false
try {
  prepareInputText('50%sale')
} catch {
  refused = true
}
check(refused, 'a literal %s is refused rather than retyped as a space')

// The result is not just "looks quoted": it has to survive a real shell unchanged.
const probe = (text) => {
  const command = `printf '%s\\n' ${prepareInputText(text)}`
  return execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }).trim()
}
for (const sample of ["it's", "';id;'", 'a;id', 'say "hi"', '50%']) {
  // A space becomes `%s` by design (`input text` turns it back into one).
  const expected = sample.replace(/ /g, '%s')
  check(probe(sample) === expected, `a shell round-trip preserves ${JSON.stringify(sample)}`)
}

// A caller cannot smuggle a second command through a keycode.
let rejected = false
try {
  resolveKeycode('KEYCODE_HOME; id')
} catch {
  rejected = true
}
check(rejected, 'a keycode with a command separator is rejected')
check(resolveKeycode('KEYCODE_HOME') === 'KEYCODE_HOME', 'a real keycode passes through')
check(resolveKeycode('home') === 'KEYCODE_HOME', 'an alias still resolves')
check(resolveKeycode('4') === '4', 'a numeric keycode passes through')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
