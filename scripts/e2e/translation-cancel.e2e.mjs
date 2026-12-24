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

it("reader turns the translation off and on after a late summary: Given paragraphs that were translated without it, Then they come from the cache", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 7_000 : 0 }, async (article, requests) => {
    const blocks = article.locator(".jiandao-translated-block-content")
    await blocks.nth(4).waitFor({ timeout: 15_000 })
    await until(() => requests().some(request => isSummary(JSON.parse(request.body)) && request.closedAt), "the summary finished")
    // The extension still has to store the summary it received.
    await setTimeout(500)
    const before = requests().length

    await pressTranslateShortcut(article)
    await blocks.first().waitFor({ state: "detached" })
    await pressTranslateShortcut(article)
    await blocks.nth(4).waitFor({ timeout: 4_000 })
    assert.equal(requests().length, before)
  })
})
