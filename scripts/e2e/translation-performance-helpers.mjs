import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { configureService, launchBrowser, pressTranslateShortcut, reportFailure } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, setupDocumentFor, startFakeService } from "./fake-service.mjs"

export const isSummary = ({ messages }) => messages[0].content.startsWith(OTHER_REQUEST_PREFIXES.summary)

export async function until(condition, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    assert.ok(Date.now() < deadline, message)
    await setTimeout(50)
  }
}

export async function withArticle(test, serviceOptions, action) {
  let active = false
  const service = await startFakeService({
    delayMs: r => active ? (serviceOptions.delayMs?.(r) ?? 0) : 0,
    statusCode: r => active ? (serviceOptions.statusCode?.(r) ?? 200) : 200,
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
    await article.goto(`${service.origin}${serviceOptions.path ?? "/article"}`)
    const before = service.completions().length
    active = true
    await pressTranslateShortcut(article)
    await action(article, () => service.completions().slice(before))
  }
  catch (error) {
    failed = true
    await reportFailure(test, context, error).catch(() => {})
    throw error
  }
  finally {
    const keep = (error) => {
      if (!failed)
        throw error
    }
    try {
      await context?.close().catch(keep)
    }
    finally {
      await service.close().catch(keep)
    }
  }
}
