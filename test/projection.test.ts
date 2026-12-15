import { assert, describe, expect, it } from "@effect/vitest"
import { Array as Arr } from "effect"
import * as ProjectV1 from "../src/acp/ProjectV1.ts"
import * as ProjectV2 from "../src/acp/ProjectV2.ts"
import type { ConfigOption } from "../src/domain/Events.ts"

// Updates are compared with `toEqual`: optional fields may hold `undefined`, which JSON drops on the wire.

const mode = (value: string): ConfigOption => ({
  id: "mode",
  name: "Mode",
  category: "mode",
  currentValue: value,
  options: [{ value: "standard", name: "Standard" }, { value: "strict", name: "Strict" }]
})

describe("ACP v1 projection", () => {
  it("creates a tool call before updating it, without v2-only statuses", () => {
    const p = ProjectV1.makeProjector({ notices: false })
    const first = p.project("s", { _tag: "ToolCall", patch: { toolCallId: "t", name: "Read", status: "pending" } })
    expect(first).toEqual([{
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Read",
      name: "Read",
      status: "pending"
    }])
    const second = p.project("s", { _tag: "ToolCall", patch: { toolCallId: "t", status: "cancelled" } })
    expect(second).toEqual([{ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" }])
  })

  it("keeps each session's tool calls apart and forgets them when its turn ends", () => {
    const p = ProjectV1.makeProjector({ notices: false })
    const call = (session: string) =>
      p.project(session, { _tag: "ToolCall", patch: { toolCallId: "t", name: "Read" } })[0]?.sessionUpdate
    assert.strictEqual(call("a"), "tool_call")
    assert.strictEqual(call("b"), "tool_call")
    p.project("a", { _tag: "State", state: "idle", stopReason: "end_turn" })
    // Session b's turn is still running; session a starts over.
    assert.strictEqual(call("b"), "tool_call_update")
    assert.strictEqual(call("a"), "tool_call")
  })

  it("drops state updates and live user echoes, and gates notices", () => {
    const p = ProjectV1.makeProjector({ notices: false })
    assert.deepStrictEqual(p.project("s", { _tag: "State", state: "running" }), [])
    assert.deepStrictEqual(p.project("s", { _tag: "UserMessage", messageId: "m", content: [] }), [])
    // v1 has no replay marker and no message upserts: a replay is its chunks.
    for (const notices of [false, true]) {
      const v1 = ProjectV1.makeProjector({ notices })
      assert.deepStrictEqual(v1.project("s", { _tag: "MessageReset", kind: "agent", messageId: "m" }), [])
      assert.deepStrictEqual(
        v1.project("s", { _tag: "ReplayComplete", gap: { severity: "warning", title: "Cut" } }),
        []
      )
    }
    assert.deepStrictEqual(p.project("s", { _tag: "Notice", severity: "info", title: "x" }), [])
    const withNotices = ProjectV1.makeProjector({ notices: true })
    assert.strictEqual(withNotices.project("s", { _tag: "Notice", severity: "info", title: "x" }).length, 1)
  })

  it("renders agent-owned terminals as text", () => {
    const p = ProjectV1.makeProjector({ notices: false })
    p.project("s", { _tag: "ToolCall", patch: { toolCallId: "b", title: "`ls`" } })
    p.project("s", { _tag: "Terminal", terminalId: "b", command: "ls" })
    const [update] = p.project("s", { _tag: "Terminal", terminalId: "b", output: "a.txt\n", exitCode: 0 })
    assert.deepStrictEqual(update, {
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      content: [{ type: "content", content: { type: "text", text: "```console\n$ ls\na.txt\n\n[exit code 0]\n```" } }]
    })
  })

  it("keeps modes in sync with the mode config option, per session", () => {
    const p = ProjectV1.makeProjector({ notices: false })
    const kinds = (sessionId: string, value: string) =>
      Arr.map(p.project(sessionId, { _tag: "ConfigOptions", options: [mode(value)] }), (u) => u.sessionUpdate)
    assert.deepStrictEqual(kinds("a", "strict"), ["config_option_update", "current_mode_update"])
    assert.deepStrictEqual(kinds("a", "strict"), ["config_option_update"])
    assert.deepStrictEqual(kinds("b", "strict"), ["config_option_update", "current_mode_update"])
    p.release("a")
    assert.deepStrictEqual(kinds("a", "strict"), ["config_option_update", "current_mode_update"])
    assert.deepStrictEqual(kinds("b", "strict"), ["config_option_update"])
    expect(ProjectV1.modeState([mode("standard")])).toEqual({
      currentModeId: "standard",
      availableModes: [{ id: "standard", name: "Standard" }, { id: "strict", name: "Strict" }]
    })
  })
})

describe("ACP v2 projection", () => {
  it("empties a replayed message with its own update, also when prompts are not echoed", () => {
    const p = ProjectV2.makeProjector({
      promptEcho: "none",
      notices: true,
      noticeIdPrefix: "notice-abc",
      everyModelOptions: false
    })
    expect([
      ...p.project({ _tag: "MessageReset", kind: "user", messageId: "u" }),
      ...p.project({ _tag: "MessageReset", kind: "agent", messageId: "a" }),
      ...p.project({ _tag: "MessageReset", kind: "thought", messageId: "a" })
    ]).toEqual([
      { sessionUpdate: "user_message", messageId: "u", content: [] },
      { sessionUpdate: "agent_message", messageId: "a", content: [] },
      { sessionUpdate: "agent_thought", messageId: "a", content: [] }
    ])
  })

  it("ends a replay with the marker, and reports a known gap after it as the client shows notices", () => {
    const gap = {
      severity: "warning",
      title: "Older messages are not shown",
      description: "Only the latest were sent."
    } as const
    const features = { promptEcho: "full" as const, noticeIdPrefix: "notice-abc", everyModelOptions: false }
    const presents = ProjectV2.makeProjector({ ...features, notices: true })
    expect(presents.project({ _tag: "ReplayComplete" })).toEqual([{ sessionUpdate: "replay_complete" }])
    expect(presents.project({ _tag: "ReplayComplete", gap })).toEqual([
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "notice", ...gap }
    ])
    // A gap that is no cause for alarm keeps its severity.
    expect(presents.project({ _tag: "ReplayComplete", gap: { ...gap, severity: "info" } })[1]).toEqual({
      sessionUpdate: "notice",
      ...gap,
      severity: "info"
    })
    const t3 = ProjectV2.makeProjector({ ...features, notices: false })
    expect(t3.project({ _tag: "ReplayComplete" })).toEqual([{ sessionUpdate: "replay_complete" }])
    expect(t3.project({ _tag: "ReplayComplete", gap })).toEqual([
      { sessionUpdate: "replay_complete" },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "notice-abc-1",
        title: gap.title,
        kind: "other",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: gap.description } }]
      }
    ])
  })

  it("says that a replay begins at a compaction on v1 only, where the client presents notices", () => {
    const begins = {
      _tag: "ReplayBeginsSummarized",
      title: "Earlier messages are not shown",
      description: "Why."
    } as const
    // v2 has the replayed compaction and the gap after the marker for it.
    const features = { promptEcho: "full" as const, noticeIdPrefix: "notice-abc", everyModelOptions: false }
    for (const notices of [false, true]) {
      expect(ProjectV2.makeProjector({ ...features, notices }).project(begins)).toEqual([])
    }
    expect(ProjectV1.makeProjector({ notices: false }).project("s", begins)).toEqual([])
    expect(ProjectV1.makeProjector({ notices: true }).project("s", begins)).toEqual([
      { sessionUpdate: "notice", severity: "info", title: "Earlier messages are not shown", description: "Why." }
    ])
  })

  it("sends notices as finished tool calls to clients that do not present notices", () => {
    const retry = { _tag: "Notice", severity: "warning", title: "Retrying (attempt 1/3)", description: "503" } as const
    const failure = { _tag: "Notice", severity: "error", title: "Letta Code failed" } as const
    const t3 = ProjectV2.makeProjector({
      promptEcho: "none",
      notices: false,
      noticeIdPrefix: "notice-abc",
      everyModelOptions: false
    })
    expect([...t3.project(retry), ...t3.project(failure)]).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "notice-abc-1",
        title: "Retrying (attempt 1/3)",
        kind: "other",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "503" } }]
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "notice-abc-2",
        title: "Letta Code failed",
        kind: "other",
        status: "failed"
      }
    ])
    const other = ProjectV2.makeProjector({
      promptEcho: "none",
      notices: true,
      noticeIdPrefix: "notice-abc",
      everyModelOptions: false
    })
    assert.deepStrictEqual(other.project(retry), [
      { sessionUpdate: "notice", severity: "warning", title: "Retrying (attempt 1/3)", description: "503" }
    ])
  })

  it("projects foreground state", () => {
    assert.deepStrictEqual(ProjectV2.project({ _tag: "State", state: "requires_action" }), [
      { sessionUpdate: "state_update", state: "requires_action" }
    ])
    assert.deepStrictEqual(
      ProjectV2.project({ _tag: "State", state: "idle", stopReason: "error", error: { code: -32603, message: "x" } }),
      [{ sessionUpdate: "state_update", state: "idle", stopReason: "error", error: { code: -32603, message: "x" } }]
    )
  })

  it("encodes terminal output as base64", () => {
    expect(ProjectV2.project({ _tag: "Terminal", terminalId: "t", output: "hé\n", exitCode: 1 })).toEqual([{
      sessionUpdate: "terminal_update",
      terminalId: "t",
      output: { data: Buffer.from("hé\n").toString("base64") },
      exitStatus: { exitCode: 1 }
    }])
  })

  // Letta Code cannot stop one tool call or one shell command (#18, #19), so nothing may offer it.
  it("never marks a tool call or a terminal as cancellable", () => {
    const updates = [
      ...ProjectV2.project({ _tag: "ToolCall", patch: { toolCallId: "t", name: "Bash", status: "pending" } }),
      ...ProjectV2.project({ _tag: "ToolCall", patch: { toolCallId: "t", status: "in_progress" } }),
      ...ProjectV2.project({ _tag: "Terminal", terminalId: "t", command: "ls", cwd: "/work" }),
      ...ProjectV2.project({ _tag: "Terminal", terminalId: "t", output: "a\n" })
    ]
    assert.deepStrictEqual(Arr.map(updates, (update) => update.sessionUpdate), [
      "tool_call_update",
      "tool_call_update",
      "terminal_update",
      "terminal_update"
    ])
    assert.isFalse(Arr.some(updates, (update) => "capabilities" in update))
  })

  it("produces git_patch diffs with absolute paths", () => {
    const [update] = ProjectV2.project({
      _tag: "ToolCall",
      patch: {
        toolCallId: "e",
        content: [{
          _tag: "Diff",
          path: "/work/a.ts",
          oldText: "x",
          newText: "y",
          hunks: [{
            oldStart: 3,
            oldLines: 1,
            newStart: 3,
            newLines: 1,
            lines: [{ type: "remove", content: "x" }, { type: "add", content: "y" }]
          }]
        }]
      }
    })
    expect(update).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "e",
      content: [{
        type: "diff",
        changes: [{ operation: "modify", path: "/work/a.ts", fileType: "text" }],
        patch: {
          format: "git_patch",
          text: "diff --git /work/a.ts /work/a.ts\n--- /work/a.ts\n+++ /work/a.ts\n@@ -3,1 +3,1 @@\n-x\n+y\n"
        }
      }]
    })
  })

  it("synthesizes a patch for new files without hunks", () => {
    assert.strictEqual(
      ProjectV2.gitPatch("/n.txt", null, "a\nb\n"),
      "diff --git /n.txt /n.txt\n--- /dev/null\n+++ /n.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n"
    )
  })

  it("uses configId for config options and typed command input", () => {
    assert.strictEqual(ProjectV2.configOptions([mode("strict")], false)[0]?.configId, "mode")
    assert.deepStrictEqual(
      ProjectV2.project({ _tag: "AvailableCommands", commands: [{ name: "c", description: "d", hint: "h" }] }),
      [{
        sessionUpdate: "available_commands_update",
        availableCommands: [{ type: "command", name: "c", description: "d", input: { type: "text", hint: "h" } }]
      }]
    )
  })
})
