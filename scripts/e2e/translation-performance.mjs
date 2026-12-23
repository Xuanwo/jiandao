/* global chrome -- service worker evaluation uses the extension storage. */
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import process from "node:process"
import { launchBrowser } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, startFakeService } from "./fake-service.mjs"
import { completionMetrics, observeCompletionRequests, observePagePerformance, readTranslationDiagnostics } from "./translation-performance-helpers.mjs"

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
  const base = new URL(origin ?? service.origin)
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
      })
      const page = await context.newPage()
      const response = await page.goto(url, { waitUntil: "load", timeout: 45_000 }).catch(() => {
        throw new Error("Performance target navigation failed")
      })
      await page.bringToFront()
      // The content script registers the emphasis highlight after it is initialized.
      await page.waitForFunction(() => CSS.highlights.has("jiandao-word-prefix"), undefined, { timeout: 15_000 }).catch(() => {
        throw new Error("Performance target did not initialize")
      })
      const measurements = await observePagePerformance(page)
      // Observe only extension-worker requests to the exact completion endpoint.
      const observer = observeCompletionRequests(context, extensionId, endpoint)
      const { startedAt } = observer
      // Exercise the same content-script message used by the popup's translate button.
      await worker.evaluate(async (pageUrl) => {
        const tab = (await chrome.tabs.query({})).find(tab => tab.url === pageUrl)
        if (tab?.id === undefined)
          throw new Error("Translation target tab is unavailable")
        const reply = await chrome.tabs.sendMessage(tab.id, { kind: "jiandao-message", type: "askManagerToTogglePageTranslation", data: { enabled: true } })
        if (!reply?.ok)
          throw new Error("Translation could not start")
      }, page.url())
      // Count translation nodes across the DOM during this run. A zero spinner
      // sample means triggered work has settled at that instant; lazy translation
      // can discover more work when the reader scrolls or the page changes.
      const samples = []
      while (Date.now() - startedAt < durationMs) {
        const counts = await measurements.sample()
        samples.push({ ms: Date.now() - startedAt, ...counts })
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
