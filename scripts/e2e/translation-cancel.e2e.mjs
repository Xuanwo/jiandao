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

it("reader stops the translation while the summary is still being generated: Given a slow summary, Then it is canceled too", async (test) => {
  await withArticle(test, { delayMs: request => isSummary(request) ? 30_000 : 0 }, async (article, requests) => {
    const summaries = () => requests().filter(request => isSummary(JSON.parse(request.body)))
    await until(() => summaries().length === 1, "the summary request reached the service")
    await pressTranslateShortcut(article)
    await until(() => summaries()[0].aborted, "the summary request was canceled")
  })
})

it("page removes an iframe that is being translated: Given more requests than connections, Then the requests of the iframe are canceled", async (test) => {
  const fromFrame = request => request.body.includes("of the long article")
  await withArticle(test, { delayMs: request => JSON.stringify(request).includes("of the long article") ? 30_000 : 0 }, async (article, requests) => {
    await article.locator(".jiandao-translated-block-content").nth(4).waitFor({ timeout: 15_000 })
    await article.evaluate(() => {
      const frame = document.createElement("iframe")
      frame.src = "/long-article?paragraphs=16"
      frame.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh"
      document.body.append(frame)
    })
    const frameRequests = () => requests().filter(request => fromFrame(request) && !isSummary(JSON.parse(request.body)))
    await until(() => frameRequests().length >= 5, "the iframe is being translated")
    await article.evaluate(() => document.querySelector("iframe").remove())
    await until(() => frameRequests().every(request => request.aborted), "every running request was canceled")
    const sent = frameRequests().length
    await setTimeout(1_000)
    assert.equal(frameRequests().length, sent)
  })
})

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
