import { assert, describe, it } from "@effect/vitest"
import { configFailure } from "../src/agent/Errors.ts"
import { isAgentNotFound, LettaRequestFailed } from "../src/letta/Errors.ts"

describe("App Server failure classification", () => {
  const failure = (reason: LettaRequestFailed["reason"], message: string, command = "update_model") =>
    new LettaRequestFailed({ command, message, reason })
  const classify = configFailure("model", "test-model")

  it("only maps an explicit value rejection to invalid config", () => {
    assert.strictEqual(classify(failure("Rejected", "unsupported model"))._tag, "InvalidConfigValue")
    assert.strictEqual(
      classify(failure("Rejected", "unsupported model", "conversation_retrieve"))._tag,
      "AgentUnavailable"
    )
    assert.strictEqual(classify(failure("Rejected", "fetch failed: ECONNREFUSED"))._tag, "AgentUnavailable")
    assert.strictEqual(
      classify(failure("Rejected", "invalid effort", "conversation_update"))._tag,
      "InvalidConfigValue"
    )
    assert.strictEqual(classify(failure("Rejected", "invalid model endpoint"))._tag, "AgentUnavailable")
    assert.strictEqual(classify(failure("Timeout", "timed out"))._tag, "AgentUnavailable")
    assert.strictEqual(classify(failure("Rejected", "401 Unauthorized"))._tag, "AgentUnavailable")
  })

  it("does not classify fragments from malformed responses as server decisions", () => {
    const bad = failure("InvalidResponse", "401 Agent test not found")
    assert.isFalse(isAgentNotFound(bad, "test"))
    const error = classify(bad)
    assert.strictEqual(error._tag, "AgentUnavailable")
    if (error._tag === "AgentUnavailable") assert.isFalse(error.auth)
  })
})
