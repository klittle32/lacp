import { assert, describe, it } from "@effect/vitest"
import { configFailure } from "../src/agent/Errors.ts"
import { isAgentNotFound, LettaRequestFailed } from "../src/letta/Errors.ts"
import * as LettaMessages from "./helpers/LettaMessages.ts"

describe("App Server failure classification", () => {
  const failure = (reason: LettaRequestFailed["reason"], message: string, command = "update_model") =>
    new LettaRequestFailed({ command, message, reason })
  const classify = configFailure("model", "test-model")
  const classifyEffort = configFailure("reasoning_effort", "low")

  it("only maps an explicit value rejection to invalid config", () => {
    assert.strictEqual(classify(failure("Rejected", LettaMessages.modelNotFound))._tag, "InvalidConfigValue")
    assert.strictEqual(
      classify(failure("Rejected", "Model not found. Provide a valid model_id...", "conversation_retrieve"))._tag,
      "AgentUnavailable"
    )
    assert.strictEqual(classify(failure("Rejected", "fetch failed: ECONNREFUSED"))._tag, "AgentUnavailable")
    assert.strictEqual(
      classifyEffort(
        failure("Rejected", LettaMessages.invalidReasoningEffort("low"), "conversation_update")
      )._tag,
      "InvalidConfigValue"
    )
    assert.strictEqual(
      classifyEffort(
        failure(
          "CliFailure",
          LettaMessages.invalidReasoningEffort("low"),
          "letta model set --conversation c --reasoning low"
        )
      )._tag,
      "InvalidConfigValue"
    )
    assert.strictEqual(
      classifyEffort(failure("CliFailure", LettaMessages.invalidReasoningEffort("low"), "doctor"))._tag,
      "AgentUnavailable"
    )
    assert.strictEqual(classify(failure("Rejected", "invalid model endpoint"))._tag, "AgentUnavailable")
    assert.strictEqual(classify(failure("Timeout", "timed out"))._tag, "AgentUnavailable")
    assert.strictEqual(classify(failure("Rejected", "401 Unauthorized"))._tag, "AgentUnavailable")
  })

  it("recognizes Letta Code and Cloud missing-agent detail strings", () => {
    const id = "agent-11111111-2222-4333-8444-555555555555"
    assert.isTrue(isAgentNotFound(failure("Rejected", LettaMessages.agentNotFound(id), "agent_retrieve"), id))
    assert.isTrue(isAgentNotFound(failure("Rejected", LettaMessages.agentNotFoundWithId(id), "agent_retrieve"), id))
    assert.isTrue(
      isAgentNotFound(failure("Rejected", LettaMessages.agentNotFoundCloud(id), "agent_retrieve"), id)
    )
    assert.isFalse(
      isAgentNotFound(failure("Rejected", LettaMessages.agentNotFoundCloud(id), "agent_retrieve"), "agent-other")
    )
    assert.isFalse(isAgentNotFound(failure("Rejected", "404", "agent_retrieve"), id))
    assert.isFalse(
      isAgentNotFound(failure("Rejected", "Agent authentication credentials not found", "agent_retrieve"), id)
    )
  })

  it("does not classify fragments from malformed responses as server decisions", () => {
    const bad = failure("InvalidResponse", "401 Agent test not found")
    assert.isFalse(isAgentNotFound(bad, "test"))
    const error = classify(bad)
    assert.strictEqual(error._tag, "AgentUnavailable")
    if (error._tag === "AgentUnavailable") assert.isFalse(error.auth)
  })
})
