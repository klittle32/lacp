/**
 * Tiny synthetic media for prompt tests, made here: nothing is downloaded or read from disk.
 */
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
