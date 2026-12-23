/* global chrome -- worker.evaluate runs in the extension service worker. */
import { setTimeout } from "node:timers/promises"
import { configureService, launchBrowser, pressTranslateShortcut, reportFailure } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, parseCompletion, setupDocumentFor, startFakeService } from "./fake-service.mjs"

export function completionMetrics(body) {
  const completion = parseCompletion(body)
  if (!completion)
    return undefined
  const { messages } = completion
  const first = messages[0].content
  const input = messages.at(-1).content
  const kind = Object.entries(OTHER_REQUEST_PREFIXES).find(([, prefix]) => first.startsWith(prefix))?.[0] ?? "translation"
  return { kind, inputCharacters: input.length, segments: input.split(/\n[ \t]*%%[ \t]*\n/).length }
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

// A fresh tab starts disabled. The popup's normal toggle message with
// enabled=false acknowledges that the content-script manager is listening.
export async function setProbeTranslation(worker, pageUrl, enabled) {
  await worker.evaluate(async ({ pageUrl, enabled }) => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === pageUrl)
    if (tab?.id === undefined)
      throw new Error("Translation target tab is unavailable")
    const deadline = Date.now() + 15_000
    do {
      const reply = await chrome.tabs.sendMessage(tab.id, { kind: "jiandao-message", type: "askManagerToTogglePageTranslation", data: { enabled } }, enabled ? undefined : { frameId: 0 }).catch(() => undefined)
      if (reply?.ok)
        return
      if (enabled)
        break
      await new Promise(resolve => setTimeout(resolve, 50))
    } while (Date.now() < deadline)
    throw new Error("Translation manager did not acknowledge the request")
  }, { pageUrl, enabled }).catch(() => {
    throw new Error(enabled ? "Translation could not start" : "Performance target did not initialize")
  })
}

// Observe the extension's own isolated world in the top frame. Page scripts
// share the DOM but cannot change the extension's prototypes or bookkeeping.
export async function observePagePerformance(page, extensionId) {
  const session = await page.context().newCDPSession(page)
  const { frameTree } = await session.send("Page.getFrameTree")
  let executionContextId
  session.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.origin === `chrome-extension://${extensionId}` && context.auxData?.type === "isolated" && context.auxData.frameId === frameTree.frame.id)
      executionContextId = context.id
  })
  await session.send("Runtime.enable")
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (executionContextId !== undefined)
      break
    await setTimeout(50)
  }
  if (executionContextId === undefined)
    throw new Error("Performance target extension world did not initialize")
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
    // Record identities at extension-side creation and insertion. Class names
    // are used only to classify those objects, never to establish ownership.
    const created = new WeakSet()
    const nodes = new Map()
    let firstTranslationAt = null
    const createElement = Document.prototype.createElement
    Document.prototype.createElement = function (...args) {
      const node = createElement.apply(this, args)
      created.add(node)
      return node
    }
    const inDocument = node => node.isConnected && node.getRootNode() === document
    const record = (node) => {
      if (created.delete(node)) {
        if (node.matches(".jiandao-translated-block-content, .jiandao-translated-inline-content"))
          nodes.set(node, "blocks")
        else if (node.matches(".jiandao-spinner"))
          nodes.set(node, "pending")
        else if (node.matches(".jiandao-translation-error-container"))
          nodes.set(node, "errors")
      }
      // A translation can be appended to a detached wrapper before the
      // batched wrapper insertion. Record the first connection in either case.
      if (firstTranslationAt === null) {
        for (const [element, kind] of nodes) {
          if (kind === "blocks" && node.contains(element) && inDocument(element)) {
            firstTranslationAt = Date.now()
            break
          }
        }
      }
    }
    for (const method of ["appendChild", "insertBefore"]) {
      const insert = Node.prototype[method]
      Node.prototype[method] = function (node, ...args) {
        const result = insert.call(this, node, ...args)
        record(node)
        return result
      }
    }
    globalThis.perfOwnedNodes = () => {
      const counts = { blocks: 0, pending: 0, errors: 0 }
      for (const [node, kind] of nodes) {
        if (inDocument(node))
          counts[kind]++
      }
      return { ...counts, firstTranslationAt }
    }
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
        ...globalThis.perfOwnedNodes(),
        longTaskCount: globalThis.perfLongTasks.count,
        longTaskDurationMs: globalThis.perfLongTasks.durationMs,
      }))
      const { blocks, pending, errors, firstTranslationAt, longTaskCount, longTaskDurationMs } = sample
      if (![blocks, pending, errors, longTaskCount, longTaskDurationMs].every(value => Number.isFinite(value) && value >= 0) || (firstTranslationAt !== null && !Number.isSafeInteger(firstTranslationAt)))
        throw new Error("Invalid performance measurement")
      return { blocks, pending, errors, firstTranslationAt, longTasks: { count: longTaskCount, durationMs: longTaskDurationMs } }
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
