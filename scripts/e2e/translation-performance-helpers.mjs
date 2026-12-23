import { configureService, launchBrowser, pressTranslateShortcut, reportFailure } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, setupDocumentFor, startFakeService } from "./fake-service.mjs"

// Parse only the message fields used for classification and size measurement.
// JSON parse errors can contain request text, so never retain the exception.
export function completionMetrics(body) {
  try {
    const { messages } = JSON.parse(body)
    if (!Array.isArray(messages) || !messages.length || !messages.every(message => typeof message?.content === "string" && typeof message.role === "string"))
      return undefined
    const first = messages[0].content
    const input = messages.at(-1).content
    const kind = Object.entries(OTHER_REQUEST_PREFIXES).find(([, prefix]) => first.startsWith(prefix))?.[0] ?? "translation"
    return { kind, inputCharacters: input.length, segments: input.split(/\n[ \t]*%%[ \t]*\n/).length }
  }
  catch {
    return undefined
  }
}

export function observeCompletionRequests(context, extensionId, endpoint) {
  const requests = new Map()
  let invalidRequests = 0
  const startedAt = Date.now()
  context.on("request", (request) => {
    const worker = request.serviceWorker()
    if (!worker || request.method() !== "POST" || request.url() !== endpoint)
      return
    const workerUrl = new URL(worker.url())
    if (workerUrl.protocol !== "chrome-extension:" || workerUrl.host !== extensionId)
      return
    const metrics = completionMetrics(request.postData())
    if (!metrics) {
      invalidRequests++
      return
    }
    requests.set(request, { ...metrics, startMs: Date.now() - startedAt })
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
  return { startedAt, snapshot: () => ({ requests: [...requests.values()], invalidRequests }) }
}

// A page can replace globals and DOM APIs in its main world. Keep the
// observer and all measurements in a separate CDP execution context.
export async function observePagePerformance(page) {
  const session = await page.context().newCDPSession(page)
  const { frameTree } = await session.send("Page.getFrameTree")
  const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "jiandao-performance-probe" })
  async function evaluate(fn) {
    const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
      expression: `(${fn.toString()})()`,
      contextId: executionContextId,
      returnByValue: true,
    })
    if (exceptionDetails)
      throw new Error("Performance measurement failed in isolated world")
    return result.value
  }
  const { elements, paragraphs, viewportHeight } = await evaluate(() => ({ elements: document.querySelectorAll("*").length, paragraphs: document.querySelectorAll("p").length, viewportHeight: innerHeight }))
  if (![elements, paragraphs, viewportHeight].every(value => Number.isFinite(value) && value >= 0))
    throw new Error("Invalid performance topology")
  await evaluate(() => {
    globalThis.perfLongTasks = { count: 0, durationMs: 0 }
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (Number.isFinite(entry.duration) && entry.duration >= 0) {
          globalThis.perfLongTasks.count++
          globalThis.perfLongTasks.durationMs += entry.duration
        }
      }
    }).observe({ entryTypes: ["longtask"] })
  })
  return {
    topology: { elements, paragraphs, viewportHeight },
    async sample() {
      const sample = await evaluate(() => ({
        blocks: document.querySelectorAll(".jiandao-translated-block-content, .jiandao-translated-inline-content").length,
        pending: document.querySelectorAll(".jiandao-spinner").length,
        errors: document.querySelectorAll(".jiandao-translation-error-container").length,
        longTaskCount: globalThis.perfLongTasks.count,
        longTaskDurationMs: globalThis.perfLongTasks.durationMs,
      }))
      const { blocks, pending, errors, longTaskCount, longTaskDurationMs } = sample
      if (![blocks, pending, errors, longTaskCount, longTaskDurationMs].every(value => Number.isFinite(value) && value >= 0))
        throw new Error("Invalid performance measurement")
      return { blocks, pending, errors, longTasks: { count: longTaskCount, durationMs: longTaskDurationMs } }
    },
  }
}

export async function readTranslationDiagnostics(worker) {
  const snapshot = await worker?.evaluate(() => {
    const buffer = globalThis.jiandaoTranslationDiagnostics
    return Array.isArray(buffer)
      ? { diagnostics: buffer, diagnosticsDropped: Number.isSafeInteger(buffer.dropped) && buffer.dropped >= 0 ? buffer.dropped : 0 }
      : undefined
  }).catch(() => undefined)
  return { diagnostics: snapshot?.diagnostics ?? [], diagnosticsDropped: snapshot?.diagnosticsDropped ?? null }
}

export function isSummary({ messages }) {
  return messages[0].content.startsWith(OTHER_REQUEST_PREFIXES.summary)
}

export async function withArticle(test, serviceOptions, action) {
  let active = false
  const service = await startFakeService({
    delayMs: request => active ? (serviceOptions.delayMs?.(request) ?? 0) : 0,
    statusCode: request => active ? (serviceOptions.statusCode?.(request) ?? 200) : 200,
  })
  let context
  let failed = false
  try {
    const browser = await launchBrowser()
    context = browser.context
    await configureService(browser.page, browser.extensionId, setupDocumentFor(service.origin))
    await browser.page.getByRole("switch", { name: "Use page context" }).click()
    await browser.page.getByRole("switch", { name: "Use page context", checked: true }).waitFor()
    const article = await context.newPage()
    await article.goto(`${service.origin}/article`)
    const requestsBefore = service.completions().length
    active = true
    await pressTranslateShortcut(article)
    await action(article, () => service.completions().slice(requestsBefore))
  }
  catch (error) {
    failed = true
    await reportFailure(test, context, error).catch(() => {})
    throw error
  }
  finally {
    const preserveFailure = (error) => {
      if (!failed)
        throw error
    }
    try {
      await context?.close().catch(preserveFailure)
    }
    finally {
      await service.close().catch(preserveFailure)
    }
  }
}
