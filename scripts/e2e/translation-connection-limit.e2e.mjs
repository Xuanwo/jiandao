import assert from "node:assert/strict"
import { it } from "node:test"
import { isSummary, withArticle } from "./translation-performance-helpers.mjs"

const PARAGRAPHS = 16

// In its own file: three rounds of slow answers need most of the runner's 120-second limit.
it("reader gets every paragraph from a slow http:// service: Given more requests than browser connections, When the last ones wait longer than a request deadline, Then none of them is canceled", async (test) => {
  await withArticle(test, {
    path: `/long-article?paragraphs=${PARAGRAPHS}`,
    delayMs: request => isSummary(request) ? 0 : 22_000,
  }, async (article, requests) => {
    await article.waitForFunction(() => (
      document.querySelector(".jiandao-translated-block-content")
      && !document.querySelector(".jiandao-spinner")
    ), undefined, { timeout: 90_000 })

    const translations = requests().filter(request => !isSummary(JSON.parse(request.body)))
    test.diagnostic(`requests: ${JSON.stringify(translations.map(({ startedAt, closedAt, aborted }) => ({ startMs: startedAt - translations[0].startedAt, durationMs: closedAt - startedAt, aborted })))}`)
    assert.ok(translations.length > 12, "the page needs more than two rounds of six connections")
    assert.equal(await article.locator(".jiandao-translation-error-container").count(), 0)
    assert.equal(await article.locator("p .jiandao-translated-block-content").count(), PARAGRAPHS)
    assert.ok(translations.every(request => request.aborted === false), "every request ran to its answer")
  })
})
