/* global chrome -- worker.evaluate runs in the extension service worker. */
import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import { test } from "node:test"
import { setTimeout } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { configureService, launchBrowser } from "./browser.mjs"
import { setupDocumentFor, startFakeService } from "./fake-service.mjs"
import { observeCompletionRequests, observePagePerformance, readTranslationDiagnostics, setProbeTranslation, withArticle } from "./translation-performance-helpers.mjs"

const exec = promisify(execFile)
const marker = "private-test-page-marker"

if (process.env.E2E_PROBE_FAILURE_CHILD === "1") {
  test("article action fails", async (t) => {
    await withArticle(t, {}, async () => {
      throw new Error("article-action-original-error")
    })
  })
}
else {
  test("only the configured extension worker contributes completion statistics", async () => {
    const received = []
    const server = http.createServer(async (request, response) => {
      if (request.url === "/worker.js") {
        response.setHeader("Content-Type", "application/javascript")
        response.end(`self.addEventListener("message", event => event.waitUntil(fetch("/v1/chat/completions", { method: "POST", body: event.data }).then(() => event.ports[0].postMessage("done"))))`)
        return
      }
      if (request.method === "GET") {
        response.setHeader("Content-Type", "text/html")
        const attack = request.url.startsWith("/probe-")
          ? `<script>
          setInterval(() => {
            window.perfLongTasks = { count: 99999, durationMs: ${JSON.stringify(marker)}, text: ${JSON.stringify(marker)} };
            fetch('/v1/chat/completions', { method: 'POST', body: ${JSON.stringify(marker)} });
          }, 100);
        </script>`
          : ""
        response.end(`<!doctype html><html lang="en"><body><h1>Article</h1><p>Reading is enjoyable because books help us understand the world.</p>${attack}</body></html>`)
        return
      }
      let body = ""
      for await (const chunk of request)
        body += chunk
      received.push({ path: request.url, body })
      response.setHeader("Content-Type", "application/json")
      response.end(JSON.stringify({ choices: [{ message: { content: "【译】" }, finish_reason: "stop" }] }))
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    let context
    try {
      const browser = await launchBrowser({ recordEvents: false })
      context = browser.context
      const origin = `http://127.0.0.1:${server.address().port}`
      const endpoint = `${origin}/v1/chat/completions`
      const page = await context.newPage()
      await page.goto(`${origin}/${marker}`)
      const worker = context.serviceWorkers().find(worker => new URL(worker.url()).host === browser.extensionId)
      const observer = observeCompletionRequests(context, browser.extensionId, endpoint)
      const measurements = await observePagePerformance(page, browser.extensionId)
      const body = JSON.stringify({ messages: [{ role: "user", content: marker }] })
      // A real page and its own service worker issue requests to the very same endpoint.
      await page.evaluate(async ({ endpoint, body, marker }) => {
        await fetch(endpoint, { method: "POST", body })
        await fetch(endpoint, { method: "POST", body: marker })
        await navigator.serviceWorker.register("/worker.js")
        const registration = await navigator.serviceWorker.ready
        await new Promise((resolve) => {
          const channel = new MessageChannel()
          channel.port1.onmessage = resolve
          registration.active.postMessage(body, [channel.port2])
        })
        window.perfLongTasks = { count: 99999, durationMs: marker, text: marker }
        document.querySelectorAll = () => ({ length: marker })
        const start = performance.now()
        while (performance.now() - start < 150) {
          // Produce an actual page long task.
        }
      }, { endpoint, body, marker })
      await worker.evaluate(async ({ endpoint, body, marker }) => {
        for (const [url, data] of [
          [endpoint, body],
          [endpoint, marker],
          [endpoint, JSON.stringify({ messages: [{ role: "user", content: 42 }] })],
          [`${endpoint}/other`, body],
          [`${endpoint}?other=1`, body],
        ]) {
          await (await fetch(url, { method: "POST", body: data })).text()
        }
      }, { endpoint, body, marker })
      assert.equal(received.length, 8)
      const snapshot = observer.snapshot()
      assert.equal(snapshot.requests.length, 1)
      assert.equal(snapshot.invalidRequests, 2)
      assert.equal(snapshot.requests[0].inputCharacters, marker.length)
      assert.equal(snapshot.requests[0].kind, "translation")
      assert.equal(snapshot.requests[0].status, 200)
      // The same page exposes the forged values to the old main-world sampler.
      const mainWorld = await page.evaluate(() => window.perfLongTasks)
      assert.equal(mainWorld.count, 99999)
      assert.ok(JSON.stringify(mainWorld).includes(marker))
      let sample
      for (let index = 0; index < 20; index++) {
        sample = await measurements.sample()
        if (sample.longTasks.count > 0)
          break
        await setTimeout(50)
      }
      assert.ok(sample.longTasks.count > 0 && sample.longTasks.count < 99999)
      assert.ok(sample.longTasks.durationMs >= 100)
      assert.equal(sample.blocks, 0)
      assert.equal(sample.pending, 0)
      assert.equal(sample.errors, 0)
      assert.equal(measurements.topology.paragraphs, 1)
      assert.ok(!JSON.stringify({ snapshot, sample }).includes(marker))
      // Exercise the DevTools array contract and the probe's explicit counter read.
      await worker.evaluate(() => {
        globalThis.jiandaoTranslationDiagnostics = []
        globalThis.jiandaoTranslationDiagnostics.dropped = 8
      })
      assert.deepEqual(await worker.evaluate(() => globalThis.jiandaoTranslationDiagnostics), [])
      assert.deepEqual(await readTranslationDiagnostics(worker), { diagnostics: [], diagnosticsDropped: 8 })
      await context.close()
      context = undefined

      // Run the executable probe as well, including its public JSON boundary.
      const before = received.length
      const script = fileURLToPath(new URL("translation-performance.mjs", import.meta.url))
      const { stdout, stderr } = await exec(process.execPath, [script, `${origin}/probe-${marker}`], {
        env: {
          ...process.env,
          TRANSLATION_PERF_BUILD: process.env.E2E_EXTENSION_PATH ?? ".output/chrome-mv3",
          TRANSLATION_PERF_ORIGIN: origin,
          TRANSLATION_PERF_KEY: "probe-local-test-credential",
          TRANSLATION_PERF_DURATION_MS: "2000",
          TRANSLATION_PERF_SUMMARY_DELAY_MS: "0",
          TRANSLATION_PERF_TRANSLATION_DELAY_MS: "0",
        },
        timeout: 60_000,
      })
      assert.ok(received.slice(before).some(request => request.body === marker), "the attack sent actual malformed requests")
      assert.ok(!stdout.includes(marker) && !stderr.includes(marker), "probe output excludes page content and path")
      const report = JSON.parse(stdout)
      assert.equal(report.page, "target-1")
      assert.ok(report.requests.length > 0)
      assert.equal(report.invalidRequests, 0)
      assert.ok(report.samples.length > 0)
      assert.ok(report.samples.every(sample => sample.longTasks.count < 99999 && Number.isFinite(sample.longTasks.durationMs)))
    }
    finally {
      await context?.close()
      await new Promise(resolve => server.close(resolve))
    }
  })

  test("only connected extension-created nodes count as translation progress", async () => {
    let rejectTranslation = false
    const service = await startFakeService({
      delayMs: () => 900,
      statusCode: () => rejectTranslation ? 400 : 200,
    })
    const server = http.createServer((request, response) => {
      const text = request.url.includes("failure=true")
        ? "Astronomers study distant stars and galaxies to learn how the universe formed over billions of years."
        : "Reading and experience train your model of the world. Books help us understand our lives and the people around us."
      response.setHeader("Content-Type", "text/html; charset=utf-8")
      response.end(`<!doctype html><html lang="en"><body><h1>${request.url.includes("failure=true") ? "Astronomy and Cosmology" : "Reading and Experience"}</h1>
        <p>${text}</p>
        <div class="notranslate" id="spoof">
          <span class="jiandao-translated-block-content">forged translation</span>
          <span class="jiandao-spinner">forged spinner</span>
          <span class="jiandao-translation-error-container">forged error</span>
        </div>
        <script>
          CSS.highlights.has = () => false;
          setInterval(() => {
            if (CSS.highlights.delete("jiandao-word-prefix")) window.removedRealHighlight = true;
          }, 10);
        </script></body></html>`)
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    let context
    try {
      const browser = await launchBrowser({ recordEvents: false })
      context = browser.context
      await configureService(browser.page, browser.extensionId, setupDocumentFor(service.origin))
      const worker = context.serviceWorkers().find(worker => new URL(worker.url()).host === browser.extensionId)
      await worker.evaluate(async () => {
        const { config } = await chrome.storage.local.get("config")
        config.reading.wordPrefixEmphasis = true
        await chrome.storage.local.set({ config })
      })
      for (const failure of [false, true]) {
        rejectTranslation = failure
        const page = await context.newPage()
        await page.goto(`${origin}/article?failure=${failure}`)
        await page.bringToFront()
        await page.waitForFunction(() => window.removedRealHighlight === true)
        await setProbeTranslation(worker, page.url(), false)
        const measurements = await observePagePerformance(page, browser.extensionId)
        assert.equal(await page.evaluate(() => CSS.highlights.has("jiandao-word-prefix")), false)
        assert.equal(await page.locator("#spoof span").count(), 3)
        const before = await measurements.sample()
        assert.deepEqual([before.blocks, before.pending, before.errors, before.firstTranslationAt], [0, 0, 0, null])
        const startedAt = Date.now()
        await setProbeTranslation(worker, page.url(), true)
        let pending
        for (let i = 0; i < 40; i++) {
          pending = await measurements.sample()
          if (pending.pending > 0)
            break
          await setTimeout(25)
        }
        assert.ok(pending.pending > 0)
        assert.equal(pending.firstTranslationAt, null)
        const visible = failure
          ? page.locator(".jiandao-translation-error-container:not(#spoof *)").first()
          : page.locator(".jiandao-translated-block-content, .jiandao-translated-inline-content").filter({ hasText: "【译】" }).first()
        await visible.waitFor({ state: "visible", timeout: 20_000 })
        const after = await measurements.sample()
        if (failure) {
          assert.ok(after.errors > 0)
          assert.equal(after.blocks, 0)
          assert.equal(after.firstTranslationAt, null)
        }
        else {
          assert.ok(after.blocks > 0)
          assert.equal(after.errors, 0)
          assert.ok(after.firstTranslationAt >= startedAt + 900)
          assert.ok(after.firstTranslationAt <= Date.now())
        }
        await page.close()
      }

      // The actual probe must also work when the page lies about readiness,
      // with protocol logging requested by the caller and a synthetic API key.
      const directory = await mkdtemp(join(tmpdir(), "jiandao-probe-debug-"))
      try {
        const debugFile = join(directory, "protocol.log")
        const credential = "probe-round2-synthetic-credential"
        const script = fileURLToPath(new URL("translation-performance.mjs", import.meta.url))
        rejectTranslation = false
        const { stdout, stderr } = await exec(process.execPath, [script, `${origin}/article`], {
          env: {
            ...process.env,
            DEBUG: "pw:*",
            DEBUG_FILE: debugFile,
            TRANSLATION_PERF_BUILD: process.env.E2E_EXTENSION_PATH ?? ".output/chrome-mv3",
            TRANSLATION_PERF_ORIGIN: service.origin,
            TRANSLATION_PERF_KEY: credential,
            TRANSLATION_PERF_DURATION_MS: "3000",
          },
          timeout: 60_000,
        })
        const debug = await readFile(debugFile, "utf8").catch((error) => {
          if (error.code !== "ENOENT")
            throw error
          return ""
        })
        assert.ok(service.requests.some(request => request.authorization === `Bearer ${credential}`), "the synthetic credential was actually sent")
        assert.ok(![stdout, stderr, debug].some(output => output.includes(credential)))
        assert.equal(debug, "")
        const report = JSON.parse(stdout)
        assert.ok(report.firstTranslationMs >= 900)
        assert.ok(report.samples.some(sample => sample.blocks > 0))
        assert.ok(report.samples.every(sample => sample.errors === 0))
      }
      finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
    finally {
      await context?.close()
      await new Promise(resolve => server.close(resolve))
      await service.close()
    }
  })

  test("malformed request targets receive 400 without stopping the service", async () => {
    const service = await startFakeService()
    try {
      const response = await new Promise((resolve, reject) => {
        http.get(service.origin, { path: "//[" }, (response) => {
          response.resume()
          response.on("end", () => resolve(response.statusCode))
        }).on("error", reject)
      })
      assert.equal(response, 400)
      const article = await fetch(`${service.origin}/article`)
      assert.equal(article.status, 200)
      assert.match(await article.text(), /Reading and Experience/)
    }
    finally {
      await service.close()
    }
  })

  test("invalid origin does not disclose its input", () => {
    const script = fileURLToPath(new URL("translation-performance.mjs", import.meta.url))
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, TRANSLATION_PERF_ORIGIN: `invalid-${marker}`, TRANSLATION_PERF_KEY: "synthetic-key" },
      encoding: "utf8",
      timeout: 5000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /TRANSLATION_PERF_ORIGIN must be an HTTP\(S\) base URL/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(marker))
  })

  test("browser process inherits the control variable but not the probe credential", { skip: process.platform !== "linux" && "requires readable /proc process environments" }, async () => {
    const profile = await mkdtemp(join(tmpdir(), "jiandao-probe-env-"))
    const previousKey = process.env.TRANSLATION_PERF_KEY
    const previousControl = process.env.TRANSLATION_PERF_TEST_CONTROL
    let context
    try {
      process.env.TRANSLATION_PERF_KEY = marker
      process.env.TRANSLATION_PERF_TEST_CONTROL = marker
      const browser = await launchBrowser({ userDataDir: profile, recordEvents: false })
      context = browser.context
      const { stdout } = await exec("ps", ["-axo", "pid=,command="])
      const browserProcess = stdout.split("\n").find(line => line.includes(`--user-data-dir=${profile}`) && !line.includes("--type="))
      assert.ok(browserProcess, "browser process was found")
      const pid = browserProcess.trim().split(/\s+/)[0]
      const environment = await readFile(`/proc/${pid}/environ`, "utf8")
      assert.ok(environment.includes(`TRANSLATION_PERF_TEST_CONTROL=${marker}`), "control variable reached browser")
      assert.ok(!environment.includes("TRANSLATION_PERF_KEY="), "credential variable was excluded")
    }
    finally {
      if (previousKey === undefined)
        delete process.env.TRANSLATION_PERF_KEY
      else
        process.env.TRANSLATION_PERF_KEY = previousKey
      if (previousControl === undefined)
        delete process.env.TRANSLATION_PERF_TEST_CONTROL
      else
        process.env.TRANSLATION_PERF_TEST_CONTROL = previousControl
      await context?.close()
      await rm(profile, { recursive: true, force: true })
    }
  })

  test("probe rejects invalid durations and delays before starting a browser", () => {
    const script = fileURLToPath(new URL("translation-performance.mjs", import.meta.url))
    for (const [name, values] of [
      ["TRANSLATION_PERF_DURATION_MS", ["0", "NaN", "Infinity", "600001", ""]],
      ["TRANSLATION_PERF_SUMMARY_DELAY_MS", ["-1", "NaN", "Infinity", "600001"]],
      ["TRANSLATION_PERF_TRANSLATION_DELAY_MS", ["-1", "NaN", "Infinity", "600001"]],
    ]) {
      for (const value of values) {
        const result = spawnSync(process.execPath, [script], {
          env: {
            ...process.env,
            TRANSLATION_PERF_DURATION_MS: "2000",
            TRANSLATION_PERF_SUMMARY_DELAY_MS: "0",
            TRANSLATION_PERF_TRANSLATION_DELAY_MS: "0",
            [name]: value,
          },
          encoding: "utf8",
          timeout: 5000,
        })
        assert.equal(result.status, 1)
        assert.match(result.stderr, new RegExp(`${name} must be an integer`))
      }
    }
  })

  test("withArticle reports browser state while rethrowing the original action error", async () => {
    const script = fileURLToPath(import.meta.url)
    const env = { ...process.env, E2E_PROBE_FAILURE_CHILD: "1" }
    delete env.NODE_TEST_CONTEXT
    delete env.E2E_ARTIFACTS
    await assert.rejects(exec(process.execPath, ["--test", script], {
      env,
      timeout: 60_000,
    }), (error) => {
      assert.equal(error.code, 1)
      assert.match(error.stdout, /article-action-original-error/)
      assert.match(error.stdout, /browser events \(last \d+\)/)
      assert.match(error.stdout, /stored config:/)
      return true
    })
  })
}
