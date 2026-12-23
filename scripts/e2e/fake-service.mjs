import http from "node:http"

function article(description) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Reading and Experience</title>${description ? `<meta name="description" content="${description}">` : ""}</head><body style="max-width:640px;margin:40px auto;font:16px/1.6 Georgia,serif">
<h1>Reading and Experience</h1>
<p>A few months ago I finished a new book, and in reviews I keep noticing words like gripping and explosive. I did not set out to write a gripping book, but that is what happened.</p>
<p>Reading and experience train your model of the world. And even if you forget the experience or what you read, its effect on your model of the world persists.</p>
<p>Your mind is like a compiled program you have lost the source of. It works, but you do not know why.</p>
<p>So what you want to do is to read things that you will be glad to have compiled into your model of the world, even if you do not remember them.</p>
</body></html>`
}

/**
 * How the first message starts in the other requests to the service: the
 * language detection prompt (src/utils/prompts/language-detection.ts) and the
 * summary prompt (src/utils/content/summary.ts).
 */
export const OTHER_REQUEST_PREFIXES = { languageDetection: "You are a language detection assistant", summary: "Summarize" }

export function parseCompletion(body) {
  try {
    const json = JSON.parse(body)
    if (Array.isArray(json?.messages) && json.messages.length > 0 && json.messages.every(message => typeof message?.role === "string" && typeof message.content === "string"))
      return json
  }
  catch {
    // A page can send malformed JSON directly to this local HTTP endpoint.
  }
  return undefined
}

/**
 * A local stand-in for an OpenAI-compatible service, plus an English article
 * to translate at `/article` (`?description=` adds a meta description).
 * `POST /v1/chat/completions` splits the last user message at the standalone
 * `%%` lines and answers each part with "【译】" and the first 24 characters
 * of the part's last line, keeping the batch separators Jiandao uses, so a
 * translated page is easy to recognize. The model "rejected-model" gets a
 * 400 answer, like a service that does not know the model.
 * Every request is recorded in `requests` for assertions; `completions()`,
 * `messages()` and `translationRequests()` expose valid completion requests.
 * `holdAnswers()` keeps the answers back until the function it returns is
 * called, like a slow service.
 */
export async function startFakeService({ delayMs = () => 0, statusCode = () => 200 } = {}) {
  const requests = []
  let heldAnswers
  const server = http.createServer(async (request, response) => {
    let url
    try {
      url = new URL(request.url, "http://localhost")
    }
    catch {
      response.statusCode = 400
      response.end("Invalid request target")
      return
    }
    if (request.method === "GET" && url.pathname === "/article") {
      response.setHeader("Content-Type", "text/html; charset=utf-8")
      response.end(article(url.searchParams.get("description")))
      return
    }
    let body = ""
    try {
      for await (const chunk of request)
        body += chunk
    }
    catch {
      response.destroy()
      return
    }
    const recorded = { method: request.method, url: request.url, authorization: request.headers.authorization, body, startedAt: Date.now() }
    requests.push(recorded)
    response.once("close", () => {
      recorded.closedAt = Date.now()
      recorded.aborted = !response.writableFinished
    })
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      const json = parseCompletion(body)
      if (!json) {
        response.statusCode = 400
        response.setHeader("Content-Type", "application/json")
        response.end(JSON.stringify({ error: { message: "Invalid completion request" } }))
        return
      }
      await heldAnswers
      if (response.destroyed)
        return
      const delay = delayMs(json)
      if (delay > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, delay)
          response.once("close", () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      if (response.destroyed)
        return
      const status = statusCode(json)
      if (status !== 200) {
        response.statusCode = status
        response.setHeader("Content-Type", "application/json")
        response.end(JSON.stringify({ error: { message: "Service rejected request" } }))
        return
      }
      if (json.model === "rejected-model") {
        response.statusCode = 400
        response.setHeader("Content-Type", "application/json")
        response.end(JSON.stringify({ error: { message: "The model rejected-model does not exist" } }))
        return
      }
      const user = [...json.messages].reverse().find(message => message.role === "user")?.content ?? ""
      const translated = user
        .split(/\r?\n[ \t]*%%[ \t]*\r?\n/)
        .map(segment => `【译】${segment.trim().split("\n").at(-1).slice(0, 24)}`)
        .join("\n%%\n")
      response.setHeader("Content-Type", "application/json")
      response.end(JSON.stringify({
        id: "chatcmpl-e2e",
        object: "chat.completion",
        created: 1,
        model: json.model,
        choices: [{ index: 0, message: { role: "assistant", content: translated }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: { message: `no route ${request.method} ${request.url}` } }))
  })
  // Port 0 asks the OS for a free port; Chromium refuses a few well-known ports, which the OS never hands out here.
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const completions = () => requests.filter(request => request.method === "POST" && request.url === "/v1/chat/completions" && parseCompletion(request.body))
  const messages = () => completions().map(({ body }) => JSON.parse(body).messages)
  const otherPrefixes = Object.values(OTHER_REQUEST_PREFIXES)
  return {
    origin,
    requests,
    completions,
    messages,
    translationRequests: () => messages().filter(([message]) => !otherPrefixes.some(prefix => message.content.startsWith(prefix))),
    holdAnswers() {
      let release
      heldAnswers = new Promise(resolve => release = resolve)
      return () => {
        heldAnswers = undefined
        release()
      }
    },
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

/** A setup document that points Jiandao at the fake service. It describes the service only. */
export function setupDocumentFor(origin, overrides = {}) {
  return {
    type: "openai-compatible",
    name: "Local gateway",
    apiKey: "local-secret-key",
    model: "fake-model",
    baseURL: `${origin}/v1/`,
    ...overrides,
  }
}
