import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { isSummary, withArticle } from "./translation-performance-helpers.mjs"

it("reader sees errors instead of indefinite spinners when translation requests hang", async (test) => {
  await withArticle(test, { delayMs: r => isSummary(r) ? 0 : 180_000 }, async (article, requests) => {
    await article.locator(".jiandao-spinner").first().waitFor({ timeout: 10_000 })
    await article.waitForFunction(() => (
      document.querySelectorAll(".jiandao-translation-error-container").length === 5
      && document.querySelectorAll(".jiandao-spinner").length === 0
    ), undefined, { timeout: 75_000 })
    await setTimeout(5_000)
    const translations = requests().filter(r => !isSummary(JSON.parse(r.body)))
    const segments = translations.reduce((sum, r) => sum + JSON.parse(r.body).messages.at(-1).content.split(/\n[ \t]*%%[ \t]*\n/).length, 0)
    assert.equal(segments, 6)
    for (const r of translations) {
      const durationMs = r.closedAt - r.startedAt
      assert.equal(r.aborted, true)
      assert.ok(durationMs >= 58_000 && durationMs <= 65_000, `closed at ${durationMs}ms`)
    }
    assert.equal(await article.locator(".jiandao-translated-block-content").count(), 0)
  })
})
