/**
 * Tiny synthetic media for prompt tests, made here: nothing is downloaded or read from disk.
 */
import { Array as Arr } from "effect"
import { Base64 } from "effect/encoding"

/** A valid 8 kHz mono 16-bit WAV file of `samples` silent samples, base64-encoded (44 bytes of header). */
export const wav = (samples: number) => {
  const bytes = new Uint8Array(44 + samples * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, value: string) => bytes.set(new TextEncoder().encode(value), offset)
  ascii(0, "RIFF")
  view.setUint32(4, 36 + samples * 2, true)
  ascii(8, "WAVEfmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 8000, true)
  view.setUint32(28, 16_000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, "data")
  view.setUint32(40, samples * 2, true)
  return Base64.encode(bytes)
}

/** A 1x1 PNG, base64-encoded. */
export const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const adler32 = (bytes: Uint8Array) => {
  let a = 1
  let b = 0
  for (const byte of bytes) {
    a = (a + byte) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

const pngChunk = (type: string, data: Uint8Array) => {
  const chunk = new Uint8Array(12 + data.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, data.length)
  chunk.set(new TextEncoder().encode(type), 4)
  chunk.set(data, 8)
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)))
  return chunk
}

/**
 * A valid RGB PNG of `width` by `height` pixels of noise, base64-encoded. The noise is the same every time, and
 * it does not compress: the file is about 3 bytes a pixel (4 characters of base64), whoever encodes it again.
 */
export const noisePng = (width: number, height: number) => {
  const stride = 1 + width * 3
  const raw = new Uint8Array(stride * height)
  let seed = 0x2545f491
  for (let i = 0; i < raw.length; i++) {
    // Each row begins with its filter type: none.
    if (i % stride === 0) continue
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    raw[i] = seed >>> 24
  }
  // A zlib stream of stored (uncompressed) deflate blocks, 65,535 bytes at most each.
  const BLOCK = 65_535
  const blocks = Math.ceil(raw.length / BLOCK)
  const zlib = new Uint8Array(2 + blocks * 5 + raw.length + 4)
  const view = new DataView(zlib.buffer)
  zlib.set([0x78, 0x01], 0)
  let at = 2
  for (let block = 0; block < blocks; block++) {
    const part = raw.subarray(block * BLOCK, (block + 1) * BLOCK)
    zlib[at] = block === blocks - 1 ? 1 : 0
    view.setUint16(at + 1, part.length, true)
    view.setUint16(at + 3, ~part.length & 0xffff, true)
    zlib.set(part, at + 5)
    at += 5 + part.length
  }
  view.setUint32(at, adler32(raw))
  const header = new Uint8Array(13)
  const head = new DataView(header.buffer)
  head.setUint32(0, width)
  head.setUint32(4, height)
  header.set([8, 2, 0, 0, 0], 8)
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib),
    pngChunk("IEND", new Uint8Array(0))
  ]
  const file = new Uint8Array(Arr.reduce(parts, 0, (total, part) => total + part.length))
  let offset = 0
  for (const part of parts) {
    file.set(part, offset)
    offset += part.length
  }
  return Base64.encode(file)
}
