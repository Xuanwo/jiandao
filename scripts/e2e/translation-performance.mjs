/* global chrome -- service worker evaluation uses the extension storage. */
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import process from "node:process"
import { OTHER_REQUEST_PREFIXES, startFakeService } from "./fake-service.mjs"

// Playwright reads its debug namespace and file sink during module loading.
// This standalone process must never log the credential-bearing protocol.
delete process.env.DEBUG
delete process.env.DEBUG_FILE
delete process.env.PWDEBUG
const { launchBrowser } = await import("./browser.mjs")
const { completionMetrics, observeCompletionRequests, observePagePerformance, readTranslationDiagnostics, setProbeTranslation } = await import("./translation-performance-helpers.mjs")

// Run against a fresh extension profile. Output contains only timing and counts.
function milliseconds(name, fallback, minimum) {
  const raw = process.env[name]
  const value = Number(raw ?? fallback)
  if (raw?.trim() === "" || !Number.isInteger(value) || value < minimum || value > 600_000)
    throw new Error(`${name} must be an integer from ${minimum} to 600000 milliseconds`)
  return value
}

const durationMs = milliseconds("TRANSLATION_PERF_DURATION_MS", 60_000, 1)
const summaryDelay = milliseconds("TRANSLATION_PERF_SUMMARY_DELAY_MS", 0, 0)
const translationDelay = milliseconds("TRANSLATION_PERF_TRANSLATION_DELAY_MS", 0, 0)
const origin = process.env.TRANSLATION_PERF_ORIGIN
const apiKey = origin ? process.env.TRANSLATION_PERF_KEY : randomUUID()
if (!apiKey)
  throw new Error("Set TRANSLATION_PERF_KEY for the live service")
const service = origin
  ? undefined
  : await startFakeService({
      delayMs: ({ messages }) => messages[0].content.startsWith(OTHER_REQUEST_PREFIXES.summary) ? summaryDelay : translationDelay,
    })
const urls = process.argv.slice(2)
const publicPages = new Map([
  ["https://github.com/redhat-et/ripwire", "/redhat-et/ripwire"],
  ["https://github.com/dmtrKovalenko/fff", "/dmtrKovalenko/fff"],
])

try {
  let base
  try {
    base = new URL(origin ?? service.origin)
  }
  catch {
    throw new Error("TRANSLATION_PERF_ORIGIN must be an HTTP(S) base URL without credentials, query or fragment")
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error("TRANSLATION_PERF_ORIGIN must be an HTTP(S) base URL without credentials, query or fragment")
  const baseURL = `${base.href.replace(/\/+$/, "")}/v1`
  const endpoint = new URL(`${baseURL}/chat/completions`).href
  for (const [index, target] of (urls.length ? urls : [...publicPages.keys()]).entries()) {
    const url = target === "/article" && service ? `${service.origin}/article` : target
    const { context, extensionId } = await launchBrowser({ extension: resolve(process.env.TRANSLATION_PERF_BUILD ?? ".output/chrome-mv3"), recordEvents: false })
    try {
      const worker = context.serviceWorkers().find(worker => new URL(worker.url()).host === extensionId)
      // Set up only the disposable profile, without a connection test or locale-dependent UI.
      await worker.evaluate(async (provider) => {
        let config
        for (let i = 0; i < 100 && !config; i++) {
          config = (await chrome.storage.local.get("config")).config
          if (!config)
            await new Promise(resolve => setTimeout(resolve, 50))
        }
        config.providersConfig = [provider]
        config.translate.providerId = provider.id
        config.reading.wordPrefixEmphasis = true
        config.translate.enableAIContentAware = true
        config.translate.translationNodeStyle.preset = "line"
        await chrome.storage.local.set({ config })
        globalThis.jiandaoTranslationDiagnostics = []
      }, {
        id: "performance-service",
        name: "Performance service",
        enabled: true,
        provider: "openai-compatible",
        apiKey,
        baseURL,
        model: process.env.TRANSLATION_PERF_MODEL ?? "group/deepseek-flash",
        body: { thinking: { type: "disabled" } },
      }).catch(() => {
        throw new Error("Performance service configuration failed")
      })
      const page = await context.newPage()
      const response = await page.goto(url, { waitUntil: "load", timeout: 45_000 }).catch(() => {
        throw new Error("Performance target navigation failed")
      })
      await page.bringToFront()
      // Confirm the actual extension listener is ready before measuring.
      await setProbeTranslation(worker, page.url(), false)
      const measurements = await observePagePerformance(page, extensionId)
      // Observe only extension-worker requests to the exact completion endpoint.
      const observer = observeCompletionRequests(context, extensionId, endpoint)
      const { startedAt } = observer
      // Exercise the same content-script message used by the popup's translate button.
      await setProbeTranslation(worker, page.url(), true)
      // Sample connected extension-created nodes in the top document. The
      // first insertion timestamp is independent of the one-second polling.
      const samples = []
      let firstTranslationMs = null
      while (true) {
        const { firstTranslationAt, ...counts } = await measurements.sample()
        if (firstTranslationAt !== null)
          firstTranslationMs = firstTranslationAt - startedAt
        samples.push({ ms: Date.now() - startedAt, ...counts })
        if (Date.now() - startedAt >= durationMs)
          break
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, durationMs - (Date.now() - startedAt)))))
      }
      // Local server timing is restricted to requests bearing the private,
      // per-run credential, which the page never receives.
      let invalidServerRequests = 0
      const serverRequests = service?.requests.filter(request => request.method === "POST" && request.url === "/v1/chat/completions" && request.authorization === `Bearer ${apiKey}` && request.startedAt >= startedAt).flatMap((request) => {
        const metrics = completionMetrics(request.body)
        if (!metrics) {
          invalidServerRequests++
          return []
        }
        return [{
          kind: metrics.kind,
          startMs: request.startedAt - startedAt,
          durationMs: request.closedAt === undefined ? undefined : request.closedAt - request.startedAt,
          aborted: request.aborted,
        }]
      })
      const currentWorker = context.serviceWorkers().find(worker => new URL(worker.url()).host === extensionId)
      const diagnosticSnapshot = await readTranslationDiagnostics(currentWorker)
      console.log(JSON.stringify({
        page: publicPages.get(target) ?? `target-${index + 1}`,
        status: response?.status(),
        topology: measurements.topology,
        firstTranslationMs,
        samples,
        ...observer.snapshot(),
        serverRequests,
        invalidServerRequests: service ? invalidServerRequests : undefined,
        ...diagnosticSnapshot,
      }))
    }
    finally {
      await context.close()
    }
  }
}
finally {
  await service?.close()
}
