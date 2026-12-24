import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { pressTranslateShortcut } from "./browser.mjs"
import { isSummary, until, withArticle } from "./translation-performance-helpers.mjs"

const translationsIn = requests => requests.filter(request => !isSummary(JSON.parse(request.body)))

for (const [action, leave] of [
  ["stops the translation", pressTranslateShortcut],
  ["leaves the page", article => article.goto("about:blank")],
  ["closes the page", article => article.close()],
]) {
  it(`reader ${action}: running requests are canceled and waiting ones are never sent`, async (test) => {
    await withArticle(test, { path: "/long-article?paragraphs=16", delayMs: r => isSummary(r) ? 0 : 30_000 }, async (article, requests) => {
      await until(() => translationsIn(requests()).length === 6, "six requests reached the service")
      await leave(article)
      await until(() => translationsIn(requests()).every(r => r.aborted), "every running request was canceled")
      await setTimeout(1_000)
      assert.equal(translationsIn(requests()).length, 6)
    })
  })
}

it("reader stops translation during a slow summary: summary is canceled too", async (test) => {
  await withArticle(test, { delayMs: r => isSummary(r) ? 30_000 : 0 }, async (article, requests) => {
    const summaries = () => requests().filter(r => isSummary(JSON.parse(r.body)))
    await until(() => summaries().length === 1, "summary reached the service")
    await pressTranslateShortcut(article)
    await until(() => summaries()[0].aborted, "summary was canceled")
  })
})

it("page removes a translating iframe: its requests are canceled", async (test) => {
  const fromFrame = r => r.body.includes("of the long article") && !isSummary(JSON.parse(r.body))
  await withArticle(test, { delayMs: r => JSON.stringify(r).includes("of the long article") ? 30_000 : 0 }, async (article, requests) => {
    await article.locator(".jiandao-translated-block-content").nth(4).waitFor({ timeout: 15_000 })
    await article.evaluate(() => {
      const frame = Object.assign(document.createElement("iframe"), { src: "/long-article?paragraphs=16" })
      frame.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh"
      document.body.append(frame)
    })
    await until(() => requests().filter(fromFrame).length >= 5, "iframe is translating")
    await article.evaluate(() => document.querySelector("iframe").remove())
    await until(() => requests().filter(fromFrame).every(r => r.aborted), "iframe requests canceled")
    const sent = requests().filter(fromFrame).length
    await setTimeout(1_000)
    assert.equal(requests().filter(fromFrame).length, sent)
  })
})

it("reader restarts translation after a late summary: earlier paragraphs come from cache", async (test) => {
  await withArticle(test, { delayMs: r => isSummary(r) ? 7_000 : 0 }, async (article, requests) => {
    const blocks = article.locator(".jiandao-translated-block-content")
    await blocks.nth(4).waitFor({ timeout: 15_000 })
    await until(() => requests().some(r => isSummary(JSON.parse(r.body)) && r.closedAt), "summary finished")
    await setTimeout(500)
    const before = requests().length
    await pressTranslateShortcut(article)
    await blocks.first().waitFor({ state: "detached" })
    await pressTranslateShortcut(article)
    await blocks.nth(4).waitFor({ timeout: 4_000 })
    assert.equal(requests().length, before)
  })
})
