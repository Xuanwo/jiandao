import { afterEach, describe, expect, it } from "vitest"
import { RequestQueue } from "../request-queue"
import { recordTranslationDiagnostic } from "../translation-diagnostics"

const diagnosticGlobal = globalThis as typeof globalThis & { jiandaoTranslationDiagnostics?: unknown }

afterEach(() => {
  delete diagnosticGlobal.jiandaoTranslationDiagnostics
})

describe("translation diagnostics", () => {
  it.each([
    { name: "non-array", buffer: {} },
    { name: "frozen empty array", buffer: Object.freeze([]) },
    { name: "frozen full array", buffer: Object.freeze(Array.from({ length: 512 }, () => ({}))) },
  ])("keeps the real queue running with a $name", async ({ buffer }) => {
    diagnosticGlobal.jiandaoTranslationDiagnostics = buffer
    const queue = new RequestQueue({ rate: 10, capacity: 2, timeoutMs: 1000, maxRetries: 0, baseRetryDelayMs: 0 })
    await expect(queue.enqueue(async () => "first", Date.now(), "first")).resolves.toBe("first")
    await expect(queue.enqueue(async () => "second", Date.now(), "second")).resolves.toBe("second")
  })

  it("keeps the newest 512 records and counts all evictions per buffer", () => {
    const buffer: { metrics: { task: number } }[] & { dropped?: number } = []
    diagnosticGlobal.jiandaoTranslationDiagnostics = buffer
    for (let task = 0; task < 520; task++)
      recordTranslationDiagnostic("queue-success", { task })
    expect(buffer.map(entry => entry.metrics.task)).toEqual(Array.from({ length: 512 }, (_, index) => index + 8))
    expect(buffer.dropped).toBe(8)
    const next: unknown[] & { dropped?: number } = []
    diagnosticGlobal.jiandaoTranslationDiagnostics = next
    recordTranslationDiagnostic("queue-success", { task: 520 })
    expect(next).toHaveLength(1)
    expect(next.dropped ?? 0).toBe(0)
  })
})
