/// <reference lib="webworker" />
// Filters one horizontal band of the image (see filterBand in png-reencode).
import { filterBand, type Band, type ReencodeOptions } from "./png-reencode"

export type FilterBandRequest = { band: Band; width: number; bpp: number; opts: ReencodeOptions }
export type FilterBandResponse = { ok: true; filtered: Uint8Array } | { ok: false; error: string }

const ctx = self as unknown as DedicatedWorkerGlobalScope

ctx.onmessage = (event: MessageEvent<FilterBandRequest>) => {
  const { band, width, bpp, opts } = event.data
  try {
    const filtered = filterBand(band, width, bpp, opts).slice()
    ctx.postMessage({ ok: true, filtered } satisfies FilterBandResponse, [filtered.buffer])
  } catch (err) {
    ctx.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) } satisfies FilterBandResponse)
  }
}
