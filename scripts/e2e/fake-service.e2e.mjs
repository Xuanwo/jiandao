import assert from "node:assert/strict"
import { it } from "node:test"
import { startFakeService } from "./fake-service.mjs"

it("local completion endpoint rejects malformed requests and continues serving translations", async () => {
  const service = await startFakeService()
  try {
    const post = body => fetch(`${service.origin}/v1/chat/completions`, { method: "POST", body })
    const invalid = [
      "private-malformed-input",
      "null",
      "{}",
      JSON.stringify({ messages: [] }),
      JSON.stringify({ messages: [null] }),
      JSON.stringify({ messages: [{ role: "user", content: 42 }] }),
    ]
    for (const body of invalid) {
      const response = await post(body)
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), { error: { message: "Invalid completion request" } })
    }
    const messages = [{ role: "user", content: "A new translation" }]
    const response = await post(JSON.stringify({ model: "fake-model", messages }))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).choices[0].message.content, "【译】A new translation")
    assert.equal(service.requests.length, invalid.length + 1)
    assert.equal(service.completions().length, 1)
    assert.deepEqual(service.translationRequests(), [messages])
  }
  finally {
    await service.close()
  }
})
