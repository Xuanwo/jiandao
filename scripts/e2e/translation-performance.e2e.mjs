import assert from "node:assert/strict"
import { it } from "node:test"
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
    await pressTranslateShortcut(article)
    await article.locator(".jiandao-translated-block-content").first().waitFor({ state: "detached" })
    rejectSummary = false
    await pressTranslateShortcut(article)
    await waitForTranslations(article, 10_000)
    assert.equal(summaryRequests(requests()).length, 2)
  })
})
