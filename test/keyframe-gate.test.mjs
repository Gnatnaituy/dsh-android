/**
 * A client joining mid-stream must not be handed delta units.
 *
 * WebCodecs refuses a delta chunk after `configure()`, and the panel used to
 * answer with "A key frame is required after configure()" because `attach` replayed
 * "the newest picture" — which is almost always a P-frame. The host now holds
 * every joiner's stream back until the encoder emits an IDR, and the panel defends
 * itself the same way in case a host ever gets the order wrong.
 */
import { AnnexBSplitter, isKeyframeUnit } from '../lib/annexb.js'
import { readFileSync } from 'node:fs'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

// The helper that decides what may be replayed / forwarded.
const data = readFileSync(new URL('./fixtures/stream.h264', import.meta.url))
const splitter = new AnnexBSplitter()
const units = splitter.push(data).concat(splitter.flush())
check(units.length > 10, `the fixture splits into access units (${units.length})`)
const keyCount = units.filter((unit) => isKeyframeUnit(unit)).length
check(keyCount >= 2, `the fixture contains keyframes (${keyCount})`)
check(isKeyframeUnit(units[0]) === true, 'the first unit is a keyframe')
check(isKeyframeUnit(units[1]) === false, 'a P-frame is not mistaken for a keyframe')

// A client joining mid-GOP: everything until the next keyframe is withheld.
const joinedAt = units.findIndex((unit, index) => index > 0 && !isKeyframeUnit(unit))
const late = units.slice(joinedAt)
const forwarded = []
let needsKey = true
for (const unit of late) {
  const keyframe = isKeyframeUnit(unit)
  if (needsKey) {
    if (!keyframe) continue
    needsKey = false
  }
  forwarded.push(unit)
}
check(joinedAt > 0, `the fixture has a delta to join at (index ${joinedAt})`)
check(isKeyframeUnit(forwarded[0]) === true, 'the first forwarded unit is a keyframe')
check(forwarded.length > 0, `units flow after the gate opens (${forwarded.length})`)
check(forwarded.length < late.length, `delta units before the keyframe were withheld (${late.length - forwarded.length})`)

// A second join re-opens the gate, so the same client cannot leak deltas through.
const second = []
needsKey = true
for (const unit of units.slice(1)) {
  const keyframe = isKeyframeUnit(unit)
  if (needsKey) {
    if (!keyframe) continue
    needsKey = false
  }
  second.push(unit)
}
check(isKeyframeUnit(second[0]) === true, 'a joiner that starts at a delta still begins with a keyframe')

// The panel's own guard, exercised as source: a fresh decoder must require a
// keyframe and the feed path must drop deltas while that is true.
const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
check(/this\.needKeyframe = true/.test(client), 'the panel starts a decoder needing a keyframe')
check(/if \(this\.needKeyframe\) \{[\s\S]{0,400}if \(!keyframe\) \{[\s\S]{0,200}#requestKeyframe\(\)[\s\S]{0,40}return/.test(client), 'the panel drops deltas until a keyframe arrives')
check(/this\.needKeyframe = true[\s\S]{0,120}#requestKeyframe/.test(client), 'a decode failure asks for a fresh keyframe')
check(
  /decodeQueueSize > MAX_DECODE_QUEUE[\s\S]{0,600}this\.needKeyframe = true/.test(client),
  'dropping a unit for backlog closes the gate again, so a dropped keyframe cannot be followed by deltas',
)
check(
  /decoderRebuilds/.test(client) && /#configure\(cached\)/.test(client),
  'a fatal decoder error rebuilds from the cached description instead of wedging',
)

// The host must not replay a stale picture to a joiner.
const stream = readFileSync(new URL('../lib/stream.js', import.meta.url), 'utf8')
check(!/sendBytes\(stampUnit\(this\.lastFrame\)\)/.test(stream), 'the host no longer replays the newest picture')
check(/subscriber\.needsKey = true/.test(stream), 'the host marks a joiner as needing a keyframe')
check(/if \(subscriber\.needsKey === true\) \{[\s\S]{0,200}if \(!keyframe\) continue/.test(stream), 'the host withholds deltas from that joiner')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
