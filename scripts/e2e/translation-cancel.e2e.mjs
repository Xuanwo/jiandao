import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { pressTranslateShortcut } from "./browser.mjs"
import { isSummary, withArticle } from "./translation-performance-helpers.mjs"

const translationsIn = requests => requests.filter(request => !isSummary(JSON.parse(request.body)))

/** Polls, because the service sees a closed connection only after the browser aborted it. */
async function until(condition, message) {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, message)
    await setTimeout(50)
  }
}

for (const [action, leave] of [
  ["stops the translation", pressTranslateShortcut],
  ["leaves the page", article => article.goto("about:blank")],
  ["closes the page", article => article.close()],
]) {
  it(`reader ${action} while a slow service works on it: Given more requests than connections, Then the running requests are canceled and the waiting ones are never sent`, async (test) => {
    await withArticle(test, {
      path: "/long-article?paragraphs=16",
      delayMs: request => isSummary(request) ? 0 : 30_000,
    }, async (article, requests) => {
      await until(() => translationsIn(requests()).length === 6, "six requests reached the service")
      await leave(article)
      await until(() => translationsIn(requests()).every(request => request.aborted), "every running request was canceled")
      // Freed connections would let waiting requests through right away.
      await setTimeout(1_000)
      assert.equal(translationsIn(requests()).length, 6)
    })
  })
}
