import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { pressTranslateShortcut } from "./browser.mjs"
import { isSummary, withArticle } from "./translation-performance-helpers.mjs"

function summaryRequests(requests) {
  return requests.filter(request => isSummary(JSON.parse(request.body)))
}

async function waitForTranslations(article, timeout) {
  const blocks = article.locator(".jiandao-translated-block-content")
  await blocks.nth(4).waitFor({ timeout })
  assert.equal(await blocks.count(), 5)
  assert.ok((await blocks.allTextContents()).every(text => text.startsWith("【译】")))
}

it("reader gets visible translations while page context is still being generated", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 25_000 : 0 }, async (article, requests) => {
    await waitForTranslations(article, 12_000)
    const summaries = summaryRequests(requests())
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].closedAt, undefined, "all visible paragraphs completed while the summary was still pending")
  })
})

it("newly discovered paragraphs use page context that finishes after the initial translations", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 8_000 : 0 }, async (article, requests) => {
    await waitForTranslations(article, 7_500)
    const [summary] = summaryRequests(requests())
    assert.equal(summary.closedAt, undefined)
    const deadline = Date.now() + 5_000
    while (!summary.closedAt && Date.now() < deadline)
      await setTimeout(50)
    assert.equal(summary.aborted, false)
    const summaryText = `【译】${JSON.parse(summary.body).messages.at(-1).content.trim().split("\n").at(-1).slice(0, 24)}`
    // The response must travel back through the background cache and message handler.
    await setTimeout(500)
    const paragraph = "A newly discovered paragraph explains why consistent reading habits matter."
    await article.evaluate((text) => {
      const element = document.createElement("p")
      element.textContent = text
      document.body.append(element)
      element.scrollIntoView()
    }, paragraph)
    await article.locator(".jiandao-translated-block-content").nth(5).waitFor({ timeout: 5_000 })
    const matching = requests().map(request => JSON.parse(request.body)).filter(request => !isSummary(request) && request.messages.at(-1).content.includes(paragraph))
    assert.equal(matching.length, 1)
    assert.ok(matching[0].messages[0].content.includes(`Webpage summary: ${summaryText}`), "the actual new translation prompt contains the completed summary")
    assert.equal(summaryRequests(requests()).length, 1)
  })
})

it("reader receives a legitimate slow translation without a duplicate request", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 0 : 25_000 }, async (article, requests) => {
    await waitForTranslations(article, 35_000)
    const translations = requests().filter(request => !isSummary(JSON.parse(request.body)))
    const segments = translations.reduce((sum, request) => sum + JSON.parse(request.body).messages.at(-1).content.split(/\n[ \t]*%%[ \t]*\n/).length, 0)
    assert.equal(segments, 6, "the title and five visible blocks were requested once each")
    assert.ok(translations.every(request => request.aborted === false), "every slow request completed at the service")
  })
})

it("reader receives translations when only the optional summary is rate limited and can retry after recovery", async (test) => {
  let rejectSummary = true
  await withArticle(test, { statusCode: request => isSummary(request) && rejectSummary ? 429 : 200 }, async (article, requests) => {
    await waitForTranslations(article, 10_000)
    assert.equal(summaryRequests(requests()).length, 1)
    const options = article.context().pages().find(page => page.url().startsWith("chrome-extension:"))
    const deadline = Date.now() + 5_000
    let learnedCeiling
    do {
      learnedCeiling = await options.evaluate(async () => {
        const { serviceLimits } = await globalThis.chrome.storage.local.get("serviceLimits")
        return Object.entries(serviceLimits ?? {}).find(([key]) => key.endsWith(":fake-model"))?.[1].pace?.ceiling
      })
      if (learnedCeiling > 0)
        break
      await setTimeout(100)
    } while (Date.now() < deadline)
    assert.ok(learnedCeiling > 0, "the summary throttle was recorded in the service pace")
    await pressTranslateShortcut(article)
    await article.locator(".jiandao-translated-block-content").first().waitFor({ state: "detached" })
    rejectSummary = false
    await pressTranslateShortcut(article)
    await waitForTranslations(article, 10_000)
    assert.equal(summaryRequests(requests()).length, 2)
  })
})
