type TranslationDiagnosticStage
  = | "cache-hit"
    | "batch-dispatch"
    | "batch-split"
    | "queue-enqueue"
    | "queue-start"
    | "queue-success"
    | "queue-failure"
    | "queue-retry"
    | "queue-drained"
    | "http-start"
    | "http-headers"
    | "http-complete"
    | "http-failure"
    | "summary-start"
    | "summary-cache-hit"
    | "summary-complete"
    | "summary-failure"

interface TranslationDiagnostic {
  stage: TranslationDiagnosticStage
  at: number
  metrics: Record<string, number>
}

// Enable for the current service worker lifetime in its DevTools console:
// globalThis.jiandaoTranslationDiagnostics = []
// Only fixed stage names and numeric measurements are kept in memory.
// The array's dropped property counts eviction since this array was installed.
const MAX_DIAGNOSTICS = 512
const attempts = new WeakMap<AbortSignal, { task: number, attempt: number }>()

type DiagnosticBuffer = TranslationDiagnostic[] & { dropped?: number }

function diagnosticsBuffer(): DiagnosticBuffer | undefined {
  const buffer = (globalThis as typeof globalThis & { jiandaoTranslationDiagnostics?: DiagnosticBuffer }).jiandaoTranslationDiagnostics
  return Array.isArray(buffer) ? buffer : undefined
}

export function bindTranslationDiagnosticAttempt(signal: AbortSignal, task: number, attempt: number): void {
  try {
    if (diagnosticsBuffer())
      attempts.set(signal, { task, attempt })
  }
  catch {
    // Optional diagnostics must never interrupt a request.
  }
}

export function recordTranslationDiagnostic(stage: TranslationDiagnosticStage, metrics: Record<string, number> = {}, signal?: AbortSignal): void {
  try {
    const diagnostics = diagnosticsBuffer()
    if (!diagnostics)
      return

    if (diagnostics.length >= MAX_DIAGNOSTICS) {
      const dropped = diagnostics.length - MAX_DIAGNOSTICS + 1
      diagnostics.splice(0, dropped)
      diagnostics.dropped = (diagnostics.dropped ?? 0) + dropped
    }
    diagnostics.push({ stage, at: Date.now(), metrics: { ...(signal && attempts.get(signal)), ...metrics } })
  }
  catch {
    // A modified or frozen DevTools buffer must never interrupt a request.
  }
}
