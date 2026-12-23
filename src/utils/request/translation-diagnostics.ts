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
const MAX_DIAGNOSTICS = 512
const attempts = new WeakMap<AbortSignal, { task: number, attempt: number }>()

function diagnosticsBuffer() {
  return (globalThis as typeof globalThis & { jiandaoTranslationDiagnostics?: TranslationDiagnostic[] }).jiandaoTranslationDiagnostics
}

export function bindTranslationDiagnosticAttempt(signal: AbortSignal, task: number, attempt: number): void {
  if (diagnosticsBuffer())
    attempts.set(signal, { task, attempt })
}

export function recordTranslationDiagnostic(stage: TranslationDiagnosticStage, metrics: Record<string, number> = {}, signal?: AbortSignal): void {
  const diagnostics = diagnosticsBuffer()
  if (!diagnostics)
    return

  if (diagnostics.length >= MAX_DIAGNOSTICS)
    diagnostics.splice(0, diagnostics.length - MAX_DIAGNOSTICS + 1)
  diagnostics.push({ stage, at: Date.now(), metrics: { ...(signal && attempts.get(signal)), ...metrics } })
}
