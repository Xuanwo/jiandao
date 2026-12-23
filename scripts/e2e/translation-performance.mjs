/* global chrome -- service worker evaluation uses the extension storage. */
import { resolve } from "node:path"
import process from "node:process"
import { launchBrowser } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, startFakeService } from "./fake-service.mjs"

// Run against a fresh extension profile. Output contains only timing and counts.
const origin = process.env.TRANSLATION_PERF_ORIGIN
const service = origin
  ? undefined
  : await startFakeService({
      delayMs: ({ messages }) => messages[0].content.startsWith(OTHER_REQUEST_PREFIXES.summary)
        ? Number(process.env.TRANSLATION_PERF_SUMMARY_DELAY_MS ?? 0)
        : Number(process.env.TRANSLATION_PERF_TRANSLATION_DELAY_MS ?? 0),
    })
const base = origin ?? service.origin
const apiKey = origin ? process.env.TRANSLATION_PERF_KEY : "local-secret-key"
if (!apiKey)
  throw new Error("Set TRANSLATION_PERF_KEY for the live service")
const urls = process.argv.slice(2)
const durationMs = Number(process.env.TRANSLATION_PERF_DURATION_MS ?? 60_000)

try {
  for (const target of urls.length ? urls : ["https://github.com/redhat-et/ripwire", "https://github.com/dmtrKovalenko/fff"]) {
    const url = target === "/article" && service ? `${base}/article` : target
    const { context } = await launchBrowser({ extension: resolve(process.env.TRANSLATION_PERF_BUILD ?? ".output/chrome-mv3"), recordEvents: false })
    try {
      const worker = context.serviceWorkers()[0]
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
        baseURL: `${base}/v1`,
        model: process.env.TRANSLATION_PERF_MODEL ?? "group/deepseek-flash",
        body: { thinking: { type: "disabled" } },
      })
      const page = await context.newPage()
      const response = await page.goto(url, { waitUntil: "load", timeout: 45_000 })
      await page.bringToFront()
      // The content script registers the emphasis highlight after it is initialized.
      await page.waitForFunction(() => CSS.highlights.has("jiandao-word-prefix"), undefined, { timeout: 15_000 })
      // Observe only numeric properties. Do not capture a trace, headers, or response bodies.
      const requests = new Map()
      let startedAt = Date.now()
      context.on("request", (request) => {
        if (request.method() !== "POST" || !request.url().startsWith(`${base}/v1/`))
          return
        const body = request.postDataJSON()
        const first = body?.messages?.[0]?.content ?? ""
        const input = body?.messages?.at(-1)?.content ?? ""
        const kind = Object.entries(OTHER_REQUEST_PREFIXES).find(([, prefix]) => first.startsWith(prefix))?.[0] ?? "translation"
        requests.set(request, { kind, startMs: Date.now() - startedAt, inputCharacters: input.length, segments: input.split(/\n[ \t]*%%[ \t]*\n/).length })
      })
      context.on("response", (response) => {
        const timing = requests.get(response.request())
        if (timing) {
          timing.status = response.status()
          timing.headersMs = Date.now() - startedAt - timing.startMs
        }
      })
      context.on("requestfinished", (request) => {
        const timing = requests.get(request)
        if (timing)
          timing.completeMs = Date.now() - startedAt - timing.startMs
      })
      context.on("requestfailed", (request) => {
        const timing = requests.get(request)
        if (timing)
          timing.failedMs = Date.now() - startedAt - timing.startMs
      })
      const topology = await page.evaluate(() => ({ elements: document.querySelectorAll("*").length, paragraphs: document.querySelectorAll("p").length, viewportHeight: innerHeight }))
      await page.evaluate(() => {
        window.perfLongTasks = { count: 0, durationMs: 0 }
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.perfLongTasks.count++
            window.perfLongTasks.durationMs += entry.duration
          }
        }).observe({ entryTypes: ["longtask"] })
      })
      startedAt = Date.now()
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
        const counts = await page.evaluate(() => ({
          blocks: document.querySelectorAll(".jiandao-translated-block-content, .jiandao-translated-inline-content").length,
          pending: document.querySelectorAll(".jiandao-spinner").length,
          errors: document.querySelectorAll(".jiandao-translation-error-container").length,
          longTasks: window.perfLongTasks,
        }))
        samples.push({ ms: Date.now() - startedAt, ...counts })
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      const serverRequests = service?.completions().filter(request => request.startedAt >= startedAt).map(request => ({
        kind: JSON.parse(request.body).messages[0].content.startsWith(OTHER_REQUEST_PREFIXES.summary) ? "summary" : "translation",
        startMs: request.startedAt - startedAt,
        durationMs: request.closedAt === undefined ? undefined : request.closedAt - request.startedAt,
        aborted: request.aborted,
      }))
      const diagnostics = await context.serviceWorkers()[0]?.evaluate(() => globalThis.jiandaoTranslationDiagnostics ?? []).catch(() => [])
      console.log(JSON.stringify({ page: new URL(url).pathname, status: response?.status(), topology, samples, requests: [...requests.values()], serverRequests, diagnostics }))
    }
    finally {
      await context.close()
    }
  }
}
finally {
  await service?.close()
}
