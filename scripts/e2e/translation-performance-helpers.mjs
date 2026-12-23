import { configureService, launchBrowser, pressTranslateShortcut, reportFailure } from "./browser.mjs"
import { OTHER_REQUEST_PREFIXES, setupDocumentFor, startFakeService } from "./fake-service.mjs"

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
    await article.goto(`${service.origin}${serviceOptions.path ?? "/article"}`)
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
