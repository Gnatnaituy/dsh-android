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
import { AnnexBSplitter, describeAccessUnit, NAL, parseSps } from '../lib/annexb.js'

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
// --- SPS profile coverage -------------------------------------------------------
// Only high profiles carry the chroma/bit-depth block after
// `seq_parameter_set_id`. Reading it unconditionally shifted every later field for
// Baseline and Main streams — a 640x368 Baseline stream parsed as 16x16, which the
// panel would size the canvas to. The shipped fixture is High profile, so this went
// unnoticed.
function buildSps(profileIdc, widthMbsMinus1, heightMapUnitsMinus1) {
  const bits = []
  const u = (count, value) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((value >> i) & 1)
  }
  const ue = (value) => {
    const n = value + 1
    const len = Math.floor(Math.log2(n))
    u(len, 0)
    u(len + 1, n)
  }
  u(8, profileIdc)
  u(8, 0) // constraint flags
  u(8, 31) // level_idc
  ue(0) // seq_parameter_set_id
  // High profiles carry the chroma/bit-depth block; Baseline and Main do not.
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
    ue(1) // chroma_format_idc = 4:2:0
    ue(0) // bit_depth_luma_minus8
    ue(0) // bit_depth_chroma_minus8
    u(1, 0) // qpprime_y_zero_transform_bypass_flag
    u(1, 0) // seq_scaling_matrix_present_flag
  }
  ue(0) // log2_max_frame_num_minus4
  ue(0) // pic_order_cnt_type
  ue(0) // log2_max_pic_order_cnt_lsb_minus4
  ue(1) // max_num_ref_frames
  u(1, 0) // gaps_in_frame_num_value_allowed_flag
  ue(widthMbsMinus1)
  ue(heightMapUnitsMinus1)
  u(1, 1) // frame_mbs_only_flag
  u(1, 1) // direct_8x8_inference_flag
  u(1, 0) // frame_cropping_flag
  u(1, 0) // vui_parameters_present_flag
  const bytes = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] ?? 0)
    bytes.push(byte)
  }
  return Buffer.from(bytes)
}

for (const [profile, name] of [[66, 'Baseline'], [77, 'Main'], [100, 'High']]) {
  const sps = buildSps(profile, 39, 22) // 640x368
  const parsed = parseSps(sps, 0)
  check(
    parsed !== undefined && parsed.width === 640 && parsed.height === 368,
    `${name} profile SPS parses to 640x368 (got ${parsed?.width}x${parsed?.height})`,
  )
}

process.exit(failures === 0 ? 0 : 1)