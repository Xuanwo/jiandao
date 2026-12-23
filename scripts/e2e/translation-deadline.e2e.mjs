import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { isSummary, withArticle } from "./translation-performance-helpers.mjs"

// Run separately from the other performance scenarios to leave room for the
// real 60-second deadline within the E2E runner's 120-second file timeout.
it("reader sees errors instead of indefinite spinners when translation requests hang", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 0 : 180_000 }, async (article, requests) => {
    await article.locator(".jiandao-spinner").first().waitFor({ timeout: 10_000 })
    await article.waitForFunction(() => (
      document.querySelectorAll(".jiandao-translation-error-container").length === 5
      && document.querySelectorAll(".jiandao-spinner").length === 0
    ), undefined, { timeout: 75_000 })

    // Observe the server before closing the browser, including the normal retry backoff.
    await setTimeout(5_000)
    const translations = requests().filter(request => !isSummary(JSON.parse(request.body)))
    const timings = translations.map(request => ({
      aborted: request.aborted,
      durationMs: request.closedAt === undefined ? undefined : request.closedAt - request.startedAt,
    }))
    test.diagnostic(`translation HTTP attempts: ${JSON.stringify(timings)}`)
    assert.ok(translations.length > 0, "translation requests reached the server")
    const segments = translations.reduce((sum, request) => sum + JSON.parse(request.body).messages.at(-1).content.split(/\n[ \t]*%%[ \t]*\n/).length, 0)
    assert.equal(segments, 6, "the title and five blocks were requested once each, without retries")
    for (const { aborted, durationMs } of timings) {
      assert.equal(aborted, true, "the service observed the connection close before sending a response")
      assert.ok(durationMs >= 58_000 && durationMs <= 65_000, `connection closed at the deadline: ${durationMs}ms`)
    }
    assert.equal(await article.locator(".jiandao-spinner").count(), 0)
    assert.equal(await article.locator(".jiandao-translation-error-container").count(), 5)
    assert.equal(await article.locator(".jiandao-translated-block-content").count(), 0)
  })
})
