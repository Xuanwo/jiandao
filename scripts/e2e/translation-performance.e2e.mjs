import assert from "node:assert/strict"
import { it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { pressTranslateShortcut } from "./browser.mjs"
import { isSummary, until, withArticle } from "./translation-performance-helpers.mjs"

const summaryRequests = requests => requests.filter(r => isSummary(JSON.parse(r.body)))

async function waitForTranslations(article, timeout) {
  const blocks = article.locator(".jiandao-translated-block-content")
  await blocks.nth(4).waitFor({ timeout })
  assert.equal(await blocks.count(), 5)
  assert.ok((await blocks.allTextContents()).every(text => text.startsWith("【译】")))
}

it("visible paragraphs translate before a slow summary finishes and later paragraphs reuse it", async (test) => {
  await withArticle(test, { delayMs: r => isSummary(r) ? 8_000 : 0 }, async (article, requests) => {
    await waitForTranslations(article, 7_500)
    const [summary] = summaryRequests(requests())
    assert.equal(summary.closedAt, undefined)
    await until(() => summary.closedAt, "late summary completed", 5_000)
    assert.equal(summary.aborted, false)
    const summaryText = `【译】${JSON.parse(summary.body).messages.at(-1).content.trim().split("\n").at(-1).slice(0, 24)}`
    await setTimeout(500)

    const paragraph = "A newly discovered paragraph explains why consistent reading habits matter."
    await article.evaluate((text) => {
      const p = Object.assign(document.createElement("p"), { textContent: text })
      document.body.append(p)
      p.scrollIntoView()
    }, paragraph)
    await article.locator(".jiandao-translated-block-content").nth(5).waitFor({ timeout: 5_000 })
    const matching = requests().map(r => JSON.parse(r.body)).filter(r => !isSummary(r) && r.messages.at(-1).content.includes(paragraph))
    assert.equal(matching.length, 1)
    assert.ok(matching[0].messages[0].content.includes(`Webpage summary: ${summaryText}`))
    assert.equal(summaryRequests(requests()).length, 1)
  })
})

it("reader receives a legitimate slow translation without a duplicate request", async (test) => {
  await withArticle(test, { delayMs: r => isSummary(r) ? 0 : 25_000 }, async (article, requests) => {
    await waitForTranslations(article, 35_000)
    const translations = requests().filter(r => !isSummary(JSON.parse(r.body)))
    const segments = translations.reduce((sum, r) => sum + JSON.parse(r.body).messages.at(-1).content.split(/\n[ \t]*%%[ \t]*\n/).length, 0)
    assert.equal(segments, 6)
    assert.ok(translations.every(r => r.aborted === false))
  })
})

it("reader receives translations when only the summary is rate limited and can retry", async (test) => {
  let rejectSummary = true
  await withArticle(test, { statusCode: r => isSummary(r) && rejectSummary ? 429 : 200 }, async (article, requests) => {
    await waitForTranslations(article, 10_000)
    assert.equal(summaryRequests(requests()).length, 1)
    const options = article.context().pages().find(p => p.url().startsWith("chrome-extension:"))
    await until(async () => (await options.evaluate(async () => {
      const { serviceLimits } = await globalThis.chrome.storage.local.get("serviceLimits")
      return Object.entries(serviceLimits ?? {}).find(([k]) => k.endsWith(":fake-model"))?.[1].pace?.ceiling
    })) > 0, "summary throttle recorded", 5_000)
    await pressTranslateShortcut(article)
    await article.locator(".jiandao-translated-block-content").first().waitFor({ state: "detached" })
    rejectSummary = false
    await pressTranslateShortcut(article)
    await waitForTranslations(article, 10_000)
    assert.equal(summaryRequests(requests()).length, 2)
  })
})
