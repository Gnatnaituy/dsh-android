/**
 * Splitting an Annex-B H.264 byte stream into what `VideoDecoder` eats.
 *
 * `screenrecord --output-format=h264 -` writes a raw Annex-B elementary stream
 * to stdout: a flat run of NAL units, each introduced by a `00 00 01` or
 * `00 00 00 01` start code, with no length prefix, no container and no
 * timestamp. The browser's `VideoDecoder` wants one *access unit* per
 * `decode()` call — every NAL unit that belongs to one picture, start codes
 * included — so the only real work between adb and WebCodecs is finding the
 * picture boundaries.
 *
 * Boundaries are decided by NAL unit *types*, never by scanning payload bytes
 * for start codes: compressed slices routinely contain emulation-prevented
 * `00 00 03 xx` runs, and a naive scan splits inside a picture and feeds the
 * decoder garbage. The rules are the ones from the H.264 spec (7.4.1.2.3):
 *
 *   - the leading non-VCL units (AUD 9, SPS 7, PPS 8, SEI 6) belong to the
 *     picture *after* them, so they never close a unit — they join the group
 *     that the following slice will complete;
 *   - a VCL slice (1, 2, 5) whose `first_mb_in_slice` is 0 starts a new picture;
 *     further slices with a non-zero value continue the current one;
 *   - a non-VCL unit that arrives *after* the current group already holds a
 *     slice opens the next group.
 *
 * @module dsh-android/annexb
 */

/** H.264 NAL unit types this parser distinguishes. */
export const NAL = {
  NON_IDR: 1,
  DATA_PARTITION_A: 2,
  DATA_PARTITION_B: 3,
  DATA_PARTITION_C: 4,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
}

/**
 * @param {number} type - a NAL unit type.
 * @returns {boolean} whether it carries picture data.
 */
function isVcl(type) {
  return type >= NAL.NON_IDR && type <= NAL.IDR
}

/**
 * @param {Buffer} data - the buffer.
 * @param {number} bit - bit index, most significant bit of byte 0 first.
 * @returns {number} 0 or 1.
 */
function bitAt(data, bit) {
  return (data[bit >> 3] >> (7 - (bit & 7))) & 1
}

/**
 * Read Exp-Golomb `ue(v)` starting at a bit offset.
 *
 * Only `first_mb_in_slice` is needed and it is the first field of every slice
 * header, so a full bitstream reader would be far more code than the job needs.
 * Malformed input returns `undefined` rather than throwing: a derailed stream is
 * a device hiccup, not a reason to tear the panel down.
 * @param {Buffer} data - bytes holding the slice header.
 * @param {number} bitOffset - first bit of the field.
 * @returns {number|undefined} the value, or undefined when unreadable.
 */
function readUeAt(data, bitOffset) {
  const totalBits = data.length * 8
  let bit = bitOffset
  let leading = 0
  while (bit < totalBits && bitAt(data, bit) === 0) {
    leading += 1
    bit += 1
    if (leading > 31) return undefined
  }
  if (bit >= totalBits) return undefined
  bit += 1 // the terminating '1'
  let value = 0
  for (let index = 0; index < leading; index += 1) {
    if (bit >= totalBits) return undefined
    value = value * 2 + bitAt(data, bit)
    bit += 1
  }
  return value
}

/**
 * Find every start code in a buffer.
 * @param {Buffer} data - the bytes to scan.
 * @returns {Array<{at: number, size: number}>} start-code offsets and lengths.
 */
function findStartCodes(data) {
  const found = []
  const limit = data.length - 3
  let index = 0
  while (index < limit) {
    if (data[index] === 0 && data[index + 1] === 0) {
      if (data[index + 2] === 1) {
        found.push({ at: index, size: 3 })
        index += 3
        continue
      }
      if (data[index + 2] === 0 && data[index + 3] === 1) {
        found.push({ at: index, size: 4 })
        index += 4
        continue
      }
    }
    index += 1
  }
  return found
}

/**
 * Incremental Annex-B splitter producing access units.
 *
 * Bytes arrive in arbitrary chunks (an adb pipe hands over whatever the device
 * flushed, often mid-NAL), so one tail buffer is kept and a group is only
 * emitted once a later unit has proved where it ends.
 */
export class AnnexBSplitter {
  constructor() {
    /** Bytes seen but not yet emitted; always begins at a start code. */
    this.buffer = Buffer.alloc(0)
    /** Absolute offset of `buffer[0]`, for diagnostics. */
    this.offset = 0
    /** Highest pending size kept while hunting for an opening start code. */
    this.maxPending = 4 * 1024 * 1024
  }

  /**
   * Feed raw bytes.
   * @param {Buffer} chunk - bytes from the stream.
   * @returns {Buffer[]} complete access units, in order.
   */
  push(chunk) {
    if (chunk.length === 0) return []
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    return this.drain(false)
  }

  /**
   * Flush the remainder. Only correct when the stream has ended, because a
   * trailing group may still have been continued by bytes that never came.
   * @returns {Buffer[]} the remainder as one access unit, when decodable.
   */
  flush() {
    return this.drain(true)
  }

  /**
   * Cut every complete access unit out of the buffered bytes.
   * @param {boolean} final - whether no more bytes can arrive.
   * @returns {Buffer[]} access units ready for the decoder.
   */
  drain(final) {
    const data = this.buffer

    // A stream may be joined mid-unit (a reconnect); drop the leading garbage
    // up to the first start code, keeping the zeros a 4-byte code might need.
    let firstCode = 0
    if (data.length >= 3 && !(data[0] === 0 && data[1] === 0 && (data[2] === 1 || (data[2] === 0 && data[3] === 1)))) {
      const codes = findStartCodes(data)
      if (codes.length === 0) {
        if (data.length > this.maxPending) {
          this.offset += data.length - 3
          this.buffer = data.subarray(data.length - 3)
        }
        return []
      }
      firstCode = codes[0].at
      // 00 00 00 01 may have lost its leading zero to the previous chunk.
      const base = firstCode >= 2 && data[firstCode - 2] === 0 && data[firstCode + 2] === 0 ? firstCode - 1 : firstCode
      if (base > 0) {
        this.offset += base
        this.buffer = data.subarray(base)
        return this.drain(final)
      }
    }

    const codes = findStartCodes(data)
    if (codes.length === 0) return []

    /** Start offsets of complete groups, plus their types. */
    const groups = []
    let groupStart = codes[0].at
    // Whether the open group already holds a slice, as decided by this scan.
    //
    // This is deliberately re-derived on every pass rather than carried across
    // chunks: the buffer is always trimmed to the open group's first start code,
    // so the whole group is re-scanned and its slice state is recovered exactly.
    // Carrying a `true` from the previous scan claimed a slice that sits *later*
    // in the buffer had already been consumed, which closed the group early —
    // SPS and PPS were then emitted as access units of their own, and the count
    // drifted from the frame count (62 units for a 60-frame stream).
    //
    // The first unit has to be classified here, because the loop below starts at
    // the second one: when a trim left a slice as the buffer's first unit, an
    // unclassified first unit meant the next picture never looked new and two
    // frames were merged into one access unit.
    const firstHeaderAt = codes[0].at + codes[0].size
    let groupHasVcl = firstHeaderAt < data.length && isVcl(data[firstHeaderAt] & 0x1f)

    for (let position = 1; position < codes.length; position += 1) {
      const code = codes[position]
      const headerAt = code.at + code.size
      // The NAL header byte must be present to know what this unit is.
      if (headerAt >= data.length) break
      const type = data[headerAt] & 0x1f

      let closes
      if (isVcl(type)) {
        // A slice starts a new picture only when first_mb_in_slice reads 0.
        const firstMb = readUeAt(data, (headerAt + 1) * 8)
        // Unreadable header (truncated by the chunk edge): wait for more bytes.
        if (firstMb === undefined) break
        closes = firstMb === 0 && groupHasVcl
      } else {
        // Leading SPS/PPS/SEI/AUD belong to the picture that follows them, so
        // they only close a group that already holds a slice.
        closes = groupHasVcl
      }

      if (closes) {
        groups.push({ start: groupStart, end: code.at })
        groupStart = code.at
        groupHasVcl = false
      }
      if (isVcl(type)) groupHasVcl = true
    }

    // The open group is complete only when the stream really ended, or when a
    // later unit proved its end (which the loop above already recorded).
    const tailStart = groupStart
    const units = groups.map((group) => data.subarray(group.start, group.end))
    const consumed = tailStart
    if (consumed > 0) {
      this.offset += consumed
      this.buffer = data.subarray(consumed)
    }
    if (final) {
      const rest = this.buffer
      this.buffer = Buffer.alloc(0)
      this.offset += rest.length
      if (rest.length > 4) units.push(rest)
    }
    return units
  }
}

/**
 * Whether an access unit can start a decode: it must carry an IDR slice.
 *
 * WebCodecs rejects a delta chunk right after `configure()`, so anything replayed
 * to a joining client has to answer this — "the newest unit" is not enough, since
 * the newest unit is usually a P-frame.
 * @param {Buffer} accessUnit - one picture.
 * @returns {boolean} whether it holds an IDR (NAL type 5).
 */
export function isKeyframeUnit(accessUnit) {
  for (const code of findStartCodes(accessUnit)) {
    if ((accessUnit[code.at + code.size] & 0x1f) === NAL.IDR) return true
  }
  return false
}

/**
 * Describe the stream to WebCodecs from one access unit's SPS.
 *
 * WebCodecs wants `codedWidth`, `codedHeight` and a `codec` string. Deriving
 * them from the SPS keeps the panel honest when the device changes size
 * (rotation, a `--size`, folding a display) without an extra adb round trip.
 * @param {Buffer} accessUnit - bytes that contain an SPS.
 * @returns {{width: number, height: number, codec: string}|undefined} the description.
 */
export function describeAccessUnit(accessUnit) {
  for (const code of findStartCodes(accessUnit)) {
    if ((accessUnit[code.at + code.size] & 0x1f) === NAL.SPS) {
      return parseSps(accessUnit, code.at + code.size + 1)
    }
  }
  return undefined
}

/**
 * Parse the SPS fields WebCodecs needs.
 * @param {Buffer} data - the containing buffer.
 * @param {number} offset - first byte after the SPS NAL header.
 * @returns {{width: number, height: number, codec: string}|undefined} the description.
 */
export function parseSps(data, offset) {
  if (offset + 3 >= data.length) return undefined
  const profileIdc = data[offset]
  const constraints = data[offset + 1]
  const levelIdc = data[offset + 2]
  const codec = `avc1.${hex2(profileIdc)}${hex2(constraints)}${hex2(levelIdc)}`

  const reader = new BitReader(unescape(data.subarray(offset + 3)))
  try {
    reader.ue() // seq_parameter_set_id
    // Only high profiles carry the chroma/bit-depth block. Reading it for Baseline
    // or Main shifts every later field: a 640x368 Baseline stream parsed as 16x16,
    // which sized the canvas to nothing and produced an undecodable picture.
    const highProfiles = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]
    let chromaFormatIdc = 1
    let separateColourPlane = false
    if (highProfiles.includes(profileIdc)) {
      chromaFormatIdc = reader.ue()
      if (chromaFormatIdc === 3) separateColourPlane = reader.u(1) === 1
      reader.ue() // bit_depth_luma_minus8
      reader.ue() // bit_depth_chroma_minus8
      reader.u(1) // qpprime_y_zero_transform_bypass_flag
      if (reader.u(1) === 1) {
        const count = chromaFormatIdc !== 3 ? 8 : 12
        for (let i = 0; i < count; i += 1) {
          if (reader.u(1) === 1) skipScalingList(reader, i < 6 ? 16 : 64)
        }
      }
    }
    reader.ue() // log2_max_frame_num_minus4
    const pocType = reader.ue()
    if (pocType === 0) {
      reader.ue() // log2_max_pic_order_cnt_lsb_minus4
    } else if (pocType === 1) {
      reader.u(1) // delta_pic_order_always_zero_flag
      reader.se() // offset_for_non_ref_pic
      reader.se() // offset_for_top_to_bottom_field
      const cycle = reader.ue()
      for (let i = 0; i < cycle; i += 1) reader.se()
    }
    reader.ue() // max_num_ref_frames
    reader.u(1) // gaps_in_frame_num_value_allowed_flag
    const widthInMbs = reader.ue() + 1
    const heightInMapUnits = reader.ue() + 1
    const frameMbsOnly = reader.u(1)
    if (frameMbsOnly === 0) reader.u(1) // mb_adaptive_frame_field_flag
    reader.u(1) // direct_8x8_inference_flag
    let width = widthInMbs * 16
    let height = heightInMapUnits * 16 * (2 - frameMbsOnly)
    if (reader.u(1) === 1) {
      const left = reader.ue()
      const right = reader.ue()
      const top = reader.ue()
      const bottom = reader.ue()
      // CropUnitX/Y from the chroma sampling factors. 4:4:4 (with or without a
      // separate colour plane) is not subsampled, and 4:0:0 is luma only.
      // H.264 7.4.2.1.1: cropping is expressed in chroma samples, so the unit comes
      // from the sampling factors. 4:0:0 is luma only, and 4:4:4 with a separate
      // colour plane is derived as if it were 4:0:0.
      const lumaOnly = chromaFormatIdc === 0 || separateColourPlane === true
      const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1
      const subHeightC = chromaFormatIdc === 1 ? 2 : 1
      const cropUnitX = lumaOnly ? 1 : subWidthC
      const cropUnitY = (lumaOnly ? 1 : subHeightC) * (2 - frameMbsOnly)
      width -= (left + right) * cropUnitX
      height -= (top + bottom) * cropUnitY
    }
    if (!(width > 0 && height > 0)) return { width: 0, height: 0, codec }
    return { width, height, codec }
  } catch {
    // A truncated or unusual SPS still yields a usable codec string; the caller
    // falls back to the size it knows separately.
    return { width: 0, height: 0, codec }
  }
}

/**
 * @param {number} value - a byte.
 * @returns {string} two lowercase hex digits.
 */
function hex2(value) {
  return value.toString(16).padStart(2, '0')
}

/**
 * Skip one scaling list.
 * @param {BitReader} reader - the stream.
 * @param {number} size - 16 for 4x4 lists, 64 for 8x8.
 */
function skipScalingList(reader, size) {
  let last = 8
  let next = 8
  for (let i = 0; i < size; i += 1) {
    if (next !== 0) next = (last + reader.se() + 256) % 256
    if (next !== 0) last = next
  }
}

/**
 * Strip `00 00 03` emulation-prevention bytes from a NAL payload.
 * @param {Buffer} data - the payload.
 * @returns {Buffer} the de-escaped payload.
 */
function unescape(data) {
  const out = Buffer.allocUnsafe(data.length)
  let length = 0
  let zeros = 0
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i]
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    out[length++] = byte
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return out.subarray(0, length)
}

/** A minimal MSB-first bit reader with Exp-Golomb support. */
class BitReader {
  /** @param {Buffer} data - de-escaped NAL payload. */
  constructor(data) {
    this.data = data
    this.bit = 0
  }

  /**
   * Read `count` bits.
   * @param {number} count - how many.
   * @returns {number} the value.
   */
  u(count) {
    let value = 0
    for (let i = 0; i < count; i += 1) {
      if (this.bit >= this.data.length * 8) throw new Error('SPS 结束')
      value = value * 2 + bitAt(this.data, this.bit)
      this.bit += 1
    }
    return value
  }

  /**
   * Read an unsigned Exp-Golomb code.
   * @returns {number} the value.
   */
  ue() {
    let leading = 0
    while (this.u(1) === 0) {
      leading += 1
      if (leading > 32) throw new Error('ue(v) 过长')
    }
    return leading === 0 ? 0 : 2 ** leading - 1 + this.u(leading)
  }

  /**
   * Read a signed Exp-Golomb code.
   * @returns {number} the value.
   */
  se() {
    const value = this.ue()
    return value % 2 === 1 ? (value + 1) / 2 : -(value / 2)
  }
}
