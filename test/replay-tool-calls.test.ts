/**
 * Replayed tool calls (issue #39): a call Letta's history holds no result for
 * is not replayed as `completed`. Its turn was cut off while it waited for an
 * approval or ran, so it is closed as interrupted, unless the turn the session
 * is running still has it.
 *
 * The rows are shaped as Letta Code 0.34.98 stores them: an
 * `approval_request_message` or `tool_call_message` for the call, and a
 * `tool_return_message` with `status` `success` or `error` for its result.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Option, pipe } from "effect"
import { NO_STORED_RESULT } from "../src/letta/Translator.ts"
import {
  initializeHybrid,
  initializeV1,
  isInput,
  start,
  type TestClient,
  text,
  unanswered
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const CONVERSATION = "conv-old"
const resume = { sessionId: CONVERSATION, cwd: "/work" }
const resumeWithReplay = { ...resume, replayFrom: { type: "start" } }
const initializeV2 = { protocolVersion: 2, info: { name: "some-editor", version: "1.0.0" }, capabilities: {} }

const BASH = "{\"command\":\"npm test\"}"

const asked = (id: string, name = "Bash", args = BASH) => ({
  id: `row-${id}`,
  message_type: "approval_request_message",
  tool_call: { tool_call_id: id, name, arguments: args }
})
const called = (id: string) => ({
  id: `row-${id}`,
  message_type: "tool_call_message",
  tool_call: { tool_call_id: id, name: "Bash", arguments: BASH }
})
const returned = (id: string, status: "success" | "error", output: string) => ({
  id: `return-${id}`,
  message_type: "tool_return_message",
  tool_call_id: id,
  status,
  tool_return: output
})

/** Answers `conversation_messages_list` with these rows, given oldest first, as all of the history. */
const stored = (fake: Fake.FakeLetta, rows: ReadonlyArray<unknown>) =>
  fake.on("conversation_messages_list", () => ({
    success: true,
    has_more: false,
    next_before: null,
    messages: Arr.reverse(rows)
  }))

/** A turn that finished, one whose call was denied, and two that were cut off: at an approval and in a tool. */
const HISTORY = [
  asked("done"),
  returned("done", "success", "ok"),
  asked("denied"),
  returned("denied", "error", "The user rejected this tool call."),
  called("running"),
  asked("asked", "mcp__editor__open", "{\"path\":\"a.ts\"}")
]

const isTool = (u: any) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
const settled = (client: TestClient) => client.dispatched.pipe(Effect.andThen(client.updates))
/** The statuses a tool call was given, in order. An update that leaves the status alone is not one. */
const statuses = (updates: ReadonlyArray<any>, id: string) =>
  pipe(
    updates,
    Arr.filter((u) => isTool(u) && u.toolCallId === id && u.status !== undefined),
    Arr.map((u): string => u.status)
  )
/** The last update of a tool call. */
const last = (updates: ReadonlyArray<any>, id: string) =>
  Option.getOrThrow(Arr.findLast(updates, (u) => isTool(u) && u.toolCallId === id))
/** The last of a list that has one. */
const final = (all: ReadonlyArray<string>) => Option.getOrThrow(Arr.last(all))
const note = { type: "content", content: { type: "text", text: NO_STORED_RESULT } }
const states = (updates: ReadonlyArray<any>) =>
  pipe(updates, Arr.filter((u) => u.sessionUpdate === "state_update"), Arr.map((u): string => u.state))

describe("a replayed tool call without a stored result", () => {
  for (const [name, initialize] of [["ACP v2", initializeV2], ["T3 Code", initializeHybrid]] as const) {
    it.live(`${name}: is cancelled with a note, a finished one is completed and a denied one failed`, () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        yield* stored(fake, HISTORY)
        const client = yield* start(fake)
        yield* client.request("initialize", initialize)
        assert.isDefined((yield* client.request("session/resume", resumeWithReplay)).result)
        const updates = yield* settled(client)
        assert.deepStrictEqual(statuses(updates, "done"), ["pending", "completed"])
        assert.deepStrictEqual(statuses(updates, "denied"), ["pending", "failed"])
        assert.deepStrictEqual(statuses(updates, "running"), ["pending", "cancelled"])
        assert.deepStrictEqual(statuses(updates, "asked"), ["pending", "cancelled"])
        // The note follows what the call showed, and nothing claims a result.
        assert.deepStrictEqual(last(updates, "running").content, [note])
        assert.deepStrictEqual(last(updates, "asked").content, [note])
        assert.isUndefined(last(updates, "asked").rawOutput)
        // Both are closed before the end of the replay, and nothing is running.
        const marker = Option.getOrThrow(Arr.findFirstIndex(updates, (u) => u.sessionUpdate === "replay_complete"))
        assert.isBelow(Option.getOrThrow(Arr.findLastIndex(updates, isTool)), marker)
        assert.deepStrictEqual(states(updates), ["idle"])
        assert.deepStrictEqual(yield* client.agentRequests, [])
      }))
  }

  it.live("ACP v1: is failed with the same note, since v1 has no cancelled status", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* stored(fake, HISTORY)
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      assert.isDefined((yield* client.request("session/load", { ...resume, mcpServers: [] })).result)
      const updates = yield* settled(client)
      assert.deepStrictEqual(statuses(updates, "done"), ["pending", "completed"])
      assert.deepStrictEqual(statuses(updates, "denied"), ["pending", "failed"])
      assert.deepStrictEqual(statuses(updates, "running"), ["pending", "failed"])
      assert.deepStrictEqual(statuses(updates, "asked"), ["pending", "failed"])
      assert.deepStrictEqual(last(updates, "asked").content, [note])
      // The denied call keeps Letta's own words, so the two failures read differently.
      assert.deepStrictEqual(last(updates, "denied").content, [
        { type: "content", content: { type: "text", text: "The user rejected this tool call." } }
      ])
    }))

  it.live("an edit keeps its diff before the note", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* stored(fake, [asked("edit", "Write", "{\"file_path\":\"/work/a.txt\",\"content\":\"new\"}")])
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      yield* client.request("session/resume", resumeWithReplay)
      const closed = last(yield* settled(client), "edit")
      assert.strictEqual(closed.status, "cancelled")
      assert.deepStrictEqual(Arr.map(closed.content, (c: any) => c.type), ["diff", "content"])
    }))
})

describe("a replayed tool call that the running turn still has", () => {
  const permission = (requestId: string, toolCallId: string) => ({
    type: "control_request",
    runtime: Fake.runtime(CONVERSATION),
    request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" }, tool_call_id: toolCallId }
  })
  const isApproval = (c: any) => c.type === "input" && c.payload.kind === "approval_response"
  const allow = (client: TestClient) =>
    Effect.gen(function*() {
      const [request] = yield* client.agentRequests
      yield* client.respond(request?.id, { outcome: { outcome: "selected", optionId: "allow" } })
    })

  /** An open session with a turn running, and the index of the next update. */
  const openWithTurn = (fake: Fake.FakeLetta, client: TestClient) =>
    Effect.gen(function*() {
      yield* client.setPermissionPolicy(unanswered)
      yield* client.request("initialize", initializeV2)
      yield* client.request("session/resume", resume)
      yield* client.request("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
      yield* fake.waitFor(isInput)
      return (yield* settled(client)).length
    })

  it.live("a pending approval stays pending through the replay, and its answer ends the call", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)
      yield* fake.emit(Fake.delta(CONVERSATION, asked("live")))
      yield* fake.emit(permission("perm-1", "live"))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action")

      // Letta has stored the request by now, after a call an earlier turn left without a result.
      yield* stored(fake, [called("old"), asked("live")])
      assert.isDefined((yield* client.request("session/resume", resumeWithReplay)).result)
      const replayed = (yield* settled(client)).slice(from)
      assert.deepStrictEqual(statuses(replayed, "old"), ["pending", "cancelled"])
      assert.isTrue(Arr.every(statuses(replayed, "live"), (status) => status === "pending"))
      assert.strictEqual(final(states(replayed)), "requires_action")
      // The request the client holds is the one it answers: none was added and none withdrawn.
      assert.strictEqual((yield* client.agentRequests).length, 1)
      assert.deepStrictEqual(yield* client.agentNotifications, [])

      yield* allow(client)
      const answer = (yield* fake.waitFor(isApproval)) as any
      assert.strictEqual(answer.payload.request_id, "perm-1")
      assert.strictEqual(answer.payload.decision.behavior, "allow")
      yield* fake.emit(Fake.delta(CONVERSATION, returned("live", "success", "ok")))
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.stopReason === "end_turn")
      const all = (yield* settled(client)).slice(from)
      assert.strictEqual(final(statuses(all, "live")), "completed")
      assert.notInclude(statuses(all, "live"), "cancelled")
    }))

  it.live("a tool that is running stays open through the replay, and its result ends it", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)
      yield* fake.emit(Fake.delta(CONVERSATION, called("live")))
      yield* fake.emit(Fake.delta(CONVERSATION, {
        message_type: "client_tool_start",
        tool_call_id: "live",
        tool_name: "Bash",
        tool_args: BASH
      }))
      yield* client.update((u) => isTool(u) && u.status === "in_progress")

      yield* stored(fake, [called("live")])
      yield* client.request("session/resume", resumeWithReplay)
      const replayed = (yield* settled(client)).slice(from)
      assert.deepStrictEqual(statuses(replayed, "live"), ["pending", "in_progress", "pending"])
      assert.strictEqual(final(states(replayed)), "running")

      yield* fake.emit(Fake.delta(CONVERSATION, returned("live", "error", "exit 1")))
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.stopReason === "end_turn")
      assert.deepStrictEqual(
        statuses((yield* settled(client)).slice(from), "live"),
        ["pending", "in_progress", "pending", "failed"]
      )
    }))

  it.live("a call the turn ends without a result is closed by the turn, as before", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)
      yield* fake.emit(Fake.delta(CONVERSATION, called("live")))
      yield* client.update((u) => isTool(u) && u.toolCallId === "live")
      yield* stored(fake, [called("live")])
      yield* client.request("session/resume", resumeWithReplay)
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.stopReason === "end_turn")
      const closing = last((yield* settled(client)).slice(from), "live")
      assert.strictEqual(closing.status, "completed")
      assert.isUndefined(closing.content)

      // The turn is over, so a later replay of the same rows has nothing to leave open.
      const mark = (yield* settled(client)).length
      yield* client.request("session/resume", resumeWithReplay)
      assert.deepStrictEqual(statuses((yield* settled(client)).slice(mark), "live"), ["pending", "cancelled"])
    }))

  it.live("work Letta runs on its own keeps its open call through the replay", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      yield* client.request("session/resume", resume)
      // No prompt: Letta started this, for example to deliver a worker's report.
      yield* fake.emit(Fake.delta(CONVERSATION, called("own")))
      yield* client.update((u) => isTool(u) && u.toolCallId === "own")
      const from = (yield* settled(client)).length
      yield* stored(fake, [called("own")])
      yield* client.request("session/resume", resumeWithReplay)
      assert.deepStrictEqual(statuses((yield* settled(client)).slice(from), "own"), ["pending"])
      yield* fake.emit(Fake.delta(CONVERSATION, returned("own", "success", "ok")))
      yield* client.update((u) => isTool(u) && u.toolCallId === "own" && u.status === "completed", from)
    }))

  it.live("an approval Letta offers again after the replay reopens the call and is asked", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* stored(fake, [asked("again")])
      const client = yield* start(fake)
      yield* client.setPermissionPolicy(unanswered)
      yield* client.request("initialize", initializeV2)
      // A new lacp cannot know yet that a live App Server still holds the approval (`recover_approvals`).
      yield* client.request("session/resume", resumeWithReplay)
      assert.deepStrictEqual(statuses(yield* settled(client), "again"), ["pending", "cancelled"])

      const request = yield* client.next((m) => m.method === "session/request_permission").pipe(Effect.forkChild)
      yield* fake.emit(permission("perm-2", "again"))
      yield* Fiber.join(request)
      const reopened = last(yield* settled(client), "again")
      assert.strictEqual(reopened.status, "pending")
      // The call's own description replaces the note.
      assert.deepStrictEqual(reopened.content, [])
      yield* allow(client)
      assert.strictEqual(((yield* fake.waitFor(isApproval)) as any).payload.request_id, "perm-2")
    }))
})
