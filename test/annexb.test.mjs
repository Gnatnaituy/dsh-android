/**
 * Test the Annex-B splitter against a real device stream.
 *
 * The parser is the one piece of this plugin that can be silently wrong: a
 * splitter that yields plausible-looking units still produces a decoder that
 * stutters or shows garbage, so it is checked against a stream captured from
 * an actual device rather than against hand-written bytes.
 *
 * Usage: node test/annexb.test.mjs [path/to/stream.h264]
 */
import { readFileSync, existsSync } from 'node:fs'
import { AnnexBSplitter, describeAccessUnit, NAL } from '../lib/annexb.js'

const path = process.argv[2] ?? '/tmp/live.h264'
if (!existsSync(path)) {
  console.error(`no stream at ${path}; capture one first`)
  process.exit(2)
}
const data = readFileSync(path)

/** Count NAL unit types in one access unit. */
function typesOf(unit) {
  const types = []
  let i = 0
  while (i + 3 < unit.length) {
    if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1) {
      types.push(unit[i + 3] & 0x1f)
      i += 3
    } else if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 0 && unit[i + 3] === 1) {
      types.push(unit[i + 4] & 0x1f)
      i += 4
    } else i += 1
  }
  return types
}

let failures = 0
function check(condition, message) {
  if (!condition) {
    failures += 1
    console.error(`  FAIL ${message}`)
  }
}

// Feed in deliberately awkward chunks: adb hands over whatever the pipe flushed,
// which is routinely mid-NAL and mid-start-code.
for (const chunkSize of [1, 7, 64, 1500, 65536, data.length]) {
  const splitter = new AnnexBSplitter()
  const units = []
  for (let i = 0; i < data.length; i += chunkSize) {
    units.push(...splitter.push(data.subarray(i, Math.min(i + chunkSize, data.length))))
  }
  units.push(...splitter.flush())

  const bytes = units.reduce((sum, unit) => sum + unit.length, 0)
  // Every input byte must end up in exactly one unit (bar leading garbage).
  check(bytes === data.length, `chunk=${chunkSize}: emitted ${bytes} of ${data.length} bytes`)
  check(units.length > 0, `chunk=${chunkSize}: no units emitted`)

  // Every unit must begin with a start code and carry exactly one picture.
  // `screenrecord` encodes one slice per frame on every device seen so far, so
  // a unit holding two slices with first_mb_in_slice==0 means two frames were
  // merged — the bug that makes a decoder play half-speed — and a unit with no
  // slice means an SPS/PPS was stranded in a picture of its own.
  let badStart = 0
  let noSlice = 0
  let mergedPictures = 0
  for (const unit of units) {
    const startsWithCode =
      (unit[0] === 0 && unit[1] === 0 && unit[2] === 1) ||
      (unit[0] === 0 && unit[1] === 0 && unit[2] === 0 && unit[3] === 1)
    if (!startsWithCode) badStart += 1
    const types = typesOf(unit)
    const slices = types.filter((type) => type === NAL.NON_IDR || type === NAL.IDR)
    if (slices.length === 0) noSlice += 1
    if (slices.length > 1) mergedPictures += 1
  }
  check(badStart === 0, `chunk=${chunkSize}: ${badStart} units not starting with a start code`)
  check(noSlice === 0, `chunk=${chunkSize}: ${noSlice} units with no slice`)
  check(mergedPictures === 0, `chunk=${chunkSize}: ${mergedPictures} units holding more than one slice`)

  // Chunk size must not change the answer: the same bytes cut the same way.
  if (chunkSize === 1) globalThis.reference = units
  else {
    const ref = globalThis.reference
    check(units.length === ref.length, `chunk=${chunkSize}: ${units.length} units vs ${ref.length} at chunk=1`)
  }

  if (chunkSize === 64) {
    console.log(`  chunk=${chunkSize}: ${units.length} access units, ${bytes} bytes`)
    const head = units.slice(0, 6).map((unit) => typesOf(unit).join(','))
    console.log(`  first units: ${head.join(' | ')}`)
    const description = describeAccessUnit(units[0])
    console.log(`  description: ${JSON.stringify(description)}`)
    check(description !== undefined, 'first unit has no SPS')
    if (description) {
      check(description.codec.startsWith('avc1.'), 'codec string malformed')
      check(description.width > 0 && description.height > 0, 'SPS gave no size')
      // The SPS size is the coded size; a 720-wide stream must report ~720.
      check(Math.abs(description.width - 720) <= 16, `width ${description.width} unexpected`)
    }
  }
}

// A truncated final unit must still flush rather than be lost.
const splitter = new AnnexBSplitter()
const units = splitter.push(data.subarray(0, Math.floor(data.length / 2)))
const tail = splitter.flush()
check(tail.length > 0 || units.length > 0, 'truncated stream lost every byte')

// Empty and tiny inputs must not throw.
new AnnexBSplitter().push(Buffer.alloc(0))
new AnnexBSplitter().push(Buffer.from([0, 0]))
new AnnexBSplitter().push(Buffer.from([0, 0, 1]))

// Independent oracle: ffmpeg decodes this exact stream to N frames. The splitter
// must produce one access unit per decoded frame — not merely a byte-exact
// partition, which a splitter that merges or splits pictures would also pass.
try {
  const { execFileSync } = await import('node:child_process')
  const probed = execFileSync(
    'ffprobe',
    ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'default=nw=1:nk=1', path],
    { encoding: 'utf8' },
  ).trim()
  const frames = Number(probed)
  const counted = new AnnexBSplitter()
  const all = [...counted.push(data), ...counted.flush()]
  if (Number.isFinite(frames) && frames > 0) {
    check(all.length === frames, `splitter produced ${all.length} access units, ffmpeg decoded ${frames} frames`)
  }
  console.log(`  oracle: ffmpeg decodes ${frames} frames, splitter produced ${all.length} access units`)
} catch (error) {
  console.log(`  oracle skipped (ffprobe unavailable): ${String(error && error.message ? error.message : error).split('\n')[0]}`)
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
