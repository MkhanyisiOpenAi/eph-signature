/// <reference lib="webworker" />
// Runs the lossless PNG re-encoder off the main thread. The per-row filter
// trials (the slow part) are split into horizontal bands handled by
// sub-workers in parallel; without nested worker support they run here.
import { assemblePng, filterBand, preparePng, splitBands, type Band, type ReencodeOptions } from "./png-reencode"
import type { FilterBandRequest, FilterBandResponse } from "./png-filter.worker"

export type OptimiseRequest = { png: ArrayBuffer; opts: ReencodeOptions; forceError?: boolean }
export type OptimiseResponse =
  | { ok: true; png: ArrayBuffer; colorType: number; ms: number; bands: number; stages: Record<string, number> }
  | { ok: false; error: string }

const ctx = self as unknown as DedicatedWorkerGlobalScope
const MAX_BANDS = 8

function filterInWorker(band: Band, width: number, bpp: number, opts: ReencodeOptions): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./png-filter.worker.ts", import.meta.url))
    w.onmessage = (e: MessageEvent<FilterBandResponse>) => {
      w.terminate()
      if (e.data.ok) resolve(e.data.filtered)
      else reject(new Error(e.data.error))
    }
    w.onerror = (e) => {
      w.terminate()
      reject(new Error(`band worker error: ${e.message || "failed to load"}`))
    }
    const msg: FilterBandRequest = { band, width, bpp, opts }
    w.postMessage(msg, [band.slice.buffer])
  })
}

ctx.onmessage = async (event: MessageEvent<OptimiseRequest>) => {
  const { png, opts, forceError } = event.data
  try {
    if (forceError) throw new Error("Forced optimiser failure (?forceOptimiseError)")
    const t0 = performance.now()
    const stages: Record<string, number> = {}
    let tLap = t0
    const lap = (name: string) => {
      const now = performance.now()
      stages[name] = Math.round(now - tLap)
      tLap = now
    }
    const prepared = preparePng(new Uint8Array(png))
    lap("decode")

    const parallel = typeof Worker !== "undefined"
    const count = parallel ? Math.max(1, Math.min(MAX_BANDS, (navigator.hardwareConcurrency || 2) - 1)) : 1
    const bands = splitBands(prepared, count)
    const filtered = parallel
      ? await Promise.all(bands.map((b) => filterInWorker(b, prepared.width, prepared.bpp, opts)))
      : bands.map((b) => filterBand(b, prepared.width, prepared.bpp, opts))
    lap("filterTrials")

    const result = assemblePng(prepared, filtered, opts)
    lap("finalDeflate")
    const out = result.png.buffer.slice(result.png.byteOffset, result.png.byteOffset + result.png.byteLength) as ArrayBuffer
    const msg: OptimiseResponse = { ok: true, png: out, colorType: result.colorType, ms: performance.now() - t0, bands: bands.length, stages }
    ctx.postMessage(msg, [out])
  } catch (err) {
    const msg: OptimiseResponse = { ok: false, error: err instanceof Error ? err.message : String(err) }
    ctx.postMessage(msg)
  }
}
