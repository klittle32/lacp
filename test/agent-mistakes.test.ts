/**
 * Proves the agent-mistake gates fail on the past mistakes from the
 * codex-merge interrogate (invented Letta strings, finding-9 unpinned guards,
 * one-way additive test files).
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, String as Str } from "effect"
import {
  additiveOnlyTestProblems,
  INVENTED_EXCEPTION_MARKER,
  inventedLettaMessageProblems,
  PAST_INVENTED_SNIPPETS,
  siblingTestSprawlProblems,
  sourcePinProblems
} from "../scripts/agent-mistakes.ts"
import { configFailure } from "../src/agent/Errors.ts"
import { isAgentNotFound, LettaRequestFailed } from "../src/letta/Errors.ts"
import * as LettaMessages from "./helpers/LettaMessages.ts"

describe("invented Letta failure strings", () => {
  it("flags the Unknown model phrase Codex invented in effort.test.ts", () => {
    const source = `error: \`${PAST_INVENTED_SNIPPETS.unknownModel}\``
    const problems = inventedLettaMessageProblems(source, "2026-12-15")
    assert.strictEqual(problems.length, 1)
    assert.include(problems[0]!.message, "LettaMessages.modelNotFound")
  })

  it("flags bare unsupported model / invalid effort unit-test inventions", () => {
    const source = `
      classify(failure("Rejected", ${PAST_INVENTED_SNIPPETS.unsupportedModel}))
      classify(failure("Rejected", ${PAST_INVENTED_SNIPPETS.invalidEffort}, "conversation_update"))
    `
    const problems = inventedLettaMessageProblems(source, "2026-12-15")
    assert.strictEqual(problems.length, 2)
  })

  it("allows a dated exception and rejects an expired or bare marker", () => {
    const phrase = PAST_INVENTED_SNIPPETS.unknownModel
    const allowed = `// ${INVENTED_EXCEPTION_MARKER} -- until Errors matches Cloud; expires 2027-06-01\n"${phrase}"`
    assert.deepStrictEqual(inventedLettaMessageProblems(allowed, "2026-12-15"), [])
    const expired = `// ${INVENTED_EXCEPTION_MARKER} -- debt; expires 2026-01-01\n"${phrase}"`
    assert.include(inventedLettaMessageProblems(expired, "2026-12-15")[0]!.message, "expired")
    const bare = `// ${INVENTED_EXCEPTION_MARKER}\n"${phrase}"`
    assert.include(inventedLettaMessageProblems(bare, "2026-12-15")[0]!.message, "expires")
  })
})

describe("finding-9 source pins", () => {
  it("fails when session.finishing cancel guards are deleted", () => {
    const problems = sourcePinProblems("src/agent/Agent.ts", "export const cancel = () => undefined\n")
    assert.isTrue(Arr.some(problems, (problem) => Str.includes(problem.message, "finishing-cancel-entry")))
    assert.isTrue(Arr.some(problems, (problem) => Str.includes(problem.message, "finishing-cancel-recheck")))
  })

  it("fails when answeredQuestions claim-once is deleted", () => {
    const problems = sourcePinProblems("src/agent/Frames.ts", "export const setForeground = () => undefined\n")
    assert.isTrue(Arr.some(problems, (problem) => Str.includes(problem.message, "question-claim-once")))
    assert.isTrue(Arr.some(problems, (problem) => Str.includes(problem.message, "question-claim-clear")))
    assert.isTrue(Arr.some(problems, (problem) => Str.includes(problem.message, "finishing-set-foreground")))
  })
})

describe("one-way additive tests", () => {
  it("rejects a sibling suite when the stem already has a file", () => {
    const problems = siblingTestSprawlProblems(
      ["test/effort.test.ts", "test/mcp-catalog.test.ts"],
      ["test/effort-rejection.test.ts"]
    )
    assert.strictEqual(problems.length, 1)
    assert.include(problems[0]!, "extend test/effort.test.ts")
  })

  it("rejects src/ changes that only add new test files", () => {
    const problems = additiveOnlyTestProblems({
      srcChanged: true,
      addedTestFiles: ["test/brand-new-area.test.ts"],
      modifiedExistingTestFiles: [],
      allowlistedAdds: []
    })
    assert.strictEqual(problems.length, 1)
    assert.include(problems[0]!, "no pre-existing test file was modified")
  })

  it("allows an allowlisted first-coverage file", () => {
    assert.deepStrictEqual(
      additiveOnlyTestProblems({
        srcChanged: true,
        addedTestFiles: ["test/agent-mistakes.test.ts"],
        modifiedExistingTestFiles: [],
        allowlistedAdds: ["test/agent-mistakes.test.ts"]
      }),
      []
    )
  })
})

const rejected = (message: string, command = "update_model") =>
  new LettaRequestFailed({ command, reason: "Rejected", message })

describe("real Letta messages (Errors.ts matches Cloud after #71)", () => {
  it("classifies Letta Cloud missing-agent 404 as AgentNotFound", () => {
    const id = "agent-11111111-2222-4333-8444-555555555555"
    assert.isTrue(isAgentNotFound(rejected(LettaMessages.agentNotFoundCloud(id), "agent_retrieve"), id))
  })

  it("maps Letta's real model-not-found text to invalid config", () => {
    const error = configFailure("model", "openai/gpt-5")(rejected(LettaMessages.modelNotFound))
    assert.strictEqual(error._tag, "InvalidConfigValue")
  })

  it("maps CliFailure invalid reasoning effort to invalid config when the message matches", () => {
    const failure = new LettaRequestFailed({
      command: "letta model set",
      reason: "CliFailure",
      message: LettaMessages.invalidReasoningEffort("low")
    })
    const error = configFailure("reasoning_effort", "low")(failure)
    assert.strictEqual(error._tag, "InvalidConfigValue")
  })
})
