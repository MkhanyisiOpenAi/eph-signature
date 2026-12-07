import type { OptimiseRequest, OptimiseResponse } from "./png-optimise.worker"
import type { ReencodeOptions } from "./png-reencode"

// Measured in the browser on the 7168x3216 design (8 filter bands in parallel):
//   dictionary trials + final level 9: 939-967 KB, 11-15 s (too close to the timeout)
//   dictionary trials + final level 8: 953-979 KB, ~8-9 s
//   level-1 standalone trials:          1.07-1.09 MB (over the 1.05 MB target)
const REENCODE_OPTIONS: ReencodeOptions = { dictionaryTrials: true, finalLevel: 8 }
const TIMEOUT_MS = 15_000

export type OptimiseResult = {
  blob: Blob
  optimised: boolean
  reason?: string
  ms?: number
  stages?: Record<string, number>
}

/**
 * Losslessly recompress a PNG in a Web Worker. Never rejects: on any failure,
 * load error or timeout it resolves with the original PNG so the download
 * always goes ahead.
 */
export function optimisePng(original: Blob, opts: { forceError?: boolean } = {}): Promise<OptimiseResult> {
  return new Promise((resolve) => {
    let worker: Worker | undefined
    let settled = false

    const finish = (result: OptimiseResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker?.terminate()
      if (!result.optimised) console.warn("PNG optimisation skipped, using original export:", result.reason)
      resolve(result)
    }
    const fallback = (reason: string) => finish({ blob: original, optimised: false, reason })

    const timer = setTimeout(() => fallback(`timed out after ${TIMEOUT_MS} ms`), TIMEOUT_MS)

    try {
      worker = new Worker(new URL("./png-optimise.worker.ts", import.meta.url))
    } catch (err) {
      fallback(`worker failed to start: ${String(err)}`)
      return
    }

    worker.onerror = (e) => fallback(`worker error: ${e.message || "failed to load"}`)
    worker.onmessageerror = () => fallback("worker message could not be decoded")
    worker.onmessage = (e: MessageEvent<OptimiseResponse>) => {
      const res = e.data
      if (!res.ok) return fallback(res.error)
      const blob = new Blob([res.png], { type: "image/png" })
      // Never hand out a bigger file than we started with.
      if (blob.size >= original.size) return fallback("optimised file was not smaller")
      finish({ blob, optimised: true, ms: res.ms, stages: res.stages })
    }

    original
      .arrayBuffer()
      .then((png) => {
        const msg: OptimiseRequest = { png, opts: REENCODE_OPTIONS, forceError: opts.forceError }
        worker?.postMessage(msg, [png])
      })
      .catch((err) => fallback(`could not read PNG: ${String(err)}`))
  })
}
