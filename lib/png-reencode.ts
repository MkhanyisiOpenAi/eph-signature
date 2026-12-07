// Lossless PNG re-encoder for the signature export.
//
// The browser's encoder writes RGBA even when every pixel is opaque and uses a
// weak filter/deflate setup. This re-encodes the same pixels:
//   1. Decode the original PNG (8-bit RGB/RGBA, non-interlaced) exactly.
//   2. Drop the alpha channel only if every pixel has alpha = 255.
//   3. For each row, try all 5 PNG filters, deflate each candidate (level 3,
//      with the previous 32 KB of filtered output as dictionary), and keep the
//      filter with the smallest output. Bands of rows can run in parallel.
//   4. Deflate the whole filtered stream once at level 9.
// Anything unexpected throws; callers fall back to the original PNG.
import { deflateSync, unzlibSync, zlibSync } from "fflate"

export type ReencodeOptions = {
  /**
   * Feed the previous 32 KB of filtered output to each trial as a deflate
   * dictionary (trials at level 3). Otherwise each candidate row is deflated on
   * its own at level 1: faster, but ~10% bigger files.
   */
  dictionaryTrials?: boolean
  /** Deflate level for the final pass over the whole filtered stream (default 9). */
  finalLevel?: 6 | 7 | 8 | 9
}

export type ReencodeResult = { png: Uint8Array; colorType: 2 | 6 }

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
// Ancillary chunks that affect how the pixels are displayed; carried over as-is.
const KEEP_CHUNKS = new Set(["cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "pHYs", "cICP"])
const WINDOW = 32 * 1024

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(type: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < type.length; i++) c = CRC_TABLE[(c ^ type[i]) & 0xff] ^ (c >>> 8)
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export type Chunk = { type: string; data: Uint8Array }

function readChunks(png: Uint8Array): Chunk[] {
  for (let i = 0; i < 8; i++) if (png[i] !== SIGNATURE[i]) throw new Error("Not a PNG file")
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const chunks: Chunk[] = []
  let pos = 8
  while (pos + 12 <= png.length) {
    const len = view.getUint32(pos)
    const type = String.fromCharCode(png[pos + 4], png[pos + 5], png[pos + 6], png[pos + 7])
    if (pos + 12 + len > png.length) throw new Error(`Truncated ${type} chunk`)
    chunks.push({ type, data: png.subarray(pos + 8, pos + 8 + len) })
    pos += 12 + len
    if (type === "IEND") break
  }
  return chunks
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Decode 8-bit RGB/RGBA non-interlaced PNG to raw pixels. */
function decode(chunks: Chunk[]) {
  const ihdr = chunks[0]
  if (ihdr?.type !== "IHDR") throw new Error("Missing IHDR")
  const v = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, ihdr.data.byteLength)
  const width = v.getUint32(0)
  const height = v.getUint32(4)
  const [bitDepth, colorType, , , interlace] = ihdr.data.subarray(8, 13)
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`Unsupported PNG format (depth ${bitDepth}, colour type ${colorType}, interlace ${interlace})`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp

  const idat = chunks.filter((c) => c.type === "IDAT")
  const total = idat.reduce((n, c) => n + c.data.length, 0)
  const zdata = new Uint8Array(total)
  let off = 0
  for (const c of idat) {
    zdata.set(c.data, off)
    off += c.data.length
  }
  const filtered = unzlibSync(zdata, { out: new Uint8Array(height * (stride + 1)) })
  if (filtered.length !== height * (stride + 1)) throw new Error("Unexpected image data length")

  const pixels = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const f = filtered[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const row = y * stride
    const prev = row - stride
    const up = y > 0
    // One loop per filter type: branching per byte made decoding ~2x slower.
    switch (f) {
      case 0:
        pixels.set(filtered.subarray(src, src + stride), row)
        break
      case 1:
        for (let x = 0; x < stride; x++) pixels[row + x] = filtered[src + x] + (x >= bpp ? pixels[row + x - bpp] : 0)
        break
      case 2:
        for (let x = 0; x < stride; x++) pixels[row + x] = filtered[src + x] + (up ? pixels[prev + x] : 0)
        break
      case 3:
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? pixels[row + x - bpp] : 0
          const b = up ? pixels[prev + x] : 0
          pixels[row + x] = filtered[src + x] + ((a + b) >> 1)
        }
        break
      case 4:
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? pixels[row + x - bpp] : 0
          const b = up ? pixels[prev + x] : 0
          const c = up && x >= bpp ? pixels[prev + x - bpp] : 0
          pixels[row + x] = filtered[src + x] + paeth(a, b, c)
        }
        break
      default:
        throw new Error(`Bad filter type ${f} on row ${y}`)
    }
  }
  return { width, height, bpp, pixels }
}

/** Drop alpha if (and only if) every pixel is fully opaque. */
function reduceAlpha(pixels: Uint8Array, bpp: number): { data: Uint8Array; bpp: number } {
  if (bpp !== 4) return { data: pixels, bpp }
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return { data: pixels, bpp }
  const rgb = new Uint8Array((pixels.length / 4) * 3)
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) {
    rgb[j] = pixels[i]
    rgb[j + 1] = pixels[i + 1]
    rgb[j + 2] = pixels[i + 2]
  }
  return { data: rgb, bpp: 3 }
}

/** Filter every row with the filter whose deflate trial is smallest. */
function filterRows(data: Uint8Array, width: number, height: number, bpp: number, opts: ReencodeOptions): Uint8Array {
  const stride = width * bpp
  const out = new Uint8Array(height * (stride + 1))
  const cands = Array.from({ length: 5 }, () => new Uint8Array(stride))
  const [c0, c1, c2, c3, c4] = cands

  for (let y = 0; y < height; y++) {
    const row = y * stride
    const prev = row - stride
    for (let x = 0; x < stride; x++) {
      const cur = data[row + x]
      const a = x >= bpp ? data[row + x - bpp] : 0
      const b = y > 0 ? data[prev + x] : 0
      const c = y > 0 && x >= bpp ? data[prev + x - bpp] : 0
      c0[x] = cur
      c1[x] = cur - a
      c2[x] = cur - b
      c3[x] = cur - ((a + b) >> 1)
      c4[x] = cur - paeth(a, b, c)
    }

    const dst = y * (stride + 1)
    const dictionary = opts.dictionaryTrials && dst > 0 ? out.subarray(Math.max(0, dst - WINDOW), dst) : undefined
    let best = 0
    let bestSize = Infinity
    for (let f = 0; f < 5; f++) {
      const size = dictionary
        ? deflateSync(cands[f], { level: 3, dictionary }).length
        : deflateSync(cands[f], { level: 1 }).length
      if (size < bestSize) {
        bestSize = size
        best = f
      }
    }
    out[dst] = best
    out.set(cands[best], dst + 1)
  }
  return out
}

function writeChunk(parts: Uint8Array[], type: string, data: Uint8Array) {
  const head = new Uint8Array(8)
  const view = new DataView(head.buffer)
  view.setUint32(0, data.length)
  const typeBytes = new Uint8Array([...type].map((ch) => ch.charCodeAt(0)))
  head.set(typeBytes, 4)
  const tail = new Uint8Array(4)
  new DataView(tail.buffer).setUint32(0, crc32(typeBytes, data))
  parts.push(head, data, tail)
}

// ---- Staged API: prepare -> filter bands (optionally in parallel workers) -> assemble ----

export type Prepared = { width: number; height: number; bpp: number; data: Uint8Array; ancillary: Chunk[] }

/** Decode the original PNG and drop alpha if every pixel is opaque. */
export function preparePng(input: Uint8Array): Prepared {
  const chunks = readChunks(input)
  const { width, height, bpp: srcBpp, pixels } = decode(chunks)
  const { data, bpp } = reduceAlpha(pixels, srcBpp)
  return { width, height, bpp, data, ancillary: chunks.filter((c) => KEEP_CHUNKS.has(c.type)) }
}

/**
 * Rows a band re-processes (and then discards) above its start, so its first
 * kept row sees nearly the same 32 KB trial dictionary as a single pass would.
 * 3 rows of the 7168 px design are ~64 KB, more than the window.
 */
const WARMUP_ROWS = 3

export type Band = { slice: Uint8Array; rows: number; keepFrom: number }

/** Split the image into `count` horizontal bands, each with its warm-up rows. */
export function splitBands(p: Prepared, count: number): Band[] {
  const stride = p.width * p.bpp
  const per = Math.ceil(p.height / count)
  const bands: Band[] = []
  for (let start = 0; start < p.height; start += per) {
    const end = Math.min(p.height, start + per)
    const from = Math.max(0, start - WARMUP_ROWS)
    bands.push({ slice: p.data.slice(from * stride, end * stride), rows: end - from, keepFrom: start - from })
  }
  return bands
}

/** Filter one band; returns only the kept rows (each prefixed by its filter byte). */
export function filterBand(band: Band, width: number, bpp: number, opts: ReencodeOptions): Uint8Array {
  const filtered = filterRows(band.slice, width, band.rows, bpp, opts)
  return filtered.subarray(band.keepFrom * (width * bpp + 1))
}

/** Deflate the filtered stream once and write the PNG. */
export function assemblePng(p: Prepared, filteredBands: Uint8Array[], opts: ReencodeOptions = {}): ReencodeResult {
  const filtered = new Uint8Array(p.height * (p.width * p.bpp + 1))
  let pos = 0
  for (const b of filteredBands) {
    filtered.set(b, pos)
    pos += b.length
  }
  if (pos !== filtered.length) throw new Error("Filtered bands do not cover the image")
  const idat = zlibSync(filtered, { level: opts.finalLevel ?? 9 })

  const colorType = p.bpp === 4 ? 6 : 2
  const ihdr = new Uint8Array(13)
  const v = new DataView(ihdr.buffer)
  v.setUint32(0, p.width)
  v.setUint32(4, p.height)
  ihdr.set([8, colorType, 0, 0, 0], 8)

  const parts: Uint8Array[] = [new Uint8Array(SIGNATURE)]
  writeChunk(parts, "IHDR", ihdr)
  for (const c of p.ancillary) writeChunk(parts, c.type, c.data)
  writeChunk(parts, "IDAT", idat)
  writeChunk(parts, "IEND", new Uint8Array(0))

  const png = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let off = 0
  for (const part of parts) {
    png.set(part, off)
    off += part.length
  }
  return { png, colorType }
}

/** Whole pipeline in the current thread (bands processed one after another). */
export function reencodePng(input: Uint8Array, opts: ReencodeOptions = {}, bands = 1): ReencodeResult {
  const p = preparePng(input)
  const filtered = splitBands(p, bands).map((b) => filterBand(b, p.width, p.bpp, opts))
  return assemblePng(p, filtered, opts)
}
