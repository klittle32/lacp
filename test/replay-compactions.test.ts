/**
 * Compactions in a replayed history (issue #32): each stored `summary_message`
 * row is replayed as a completed `compaction_update` on ACP v2, at the row's
 * place among the messages, under an id made from the row's id.
 *
 * Two histories, by how Letta's backends store a compacted conversation:
 *
 * - `fixtures/compaction-history.json` holds two real reads from Letta Code
 *   0.34.98 on its local backend (a throwaway home, the scripted model, a
 *   40,000-token window), with every text replaced by `<redacted>`:
 *   `afterAutomatic` after an automatic compaction, `afterManual` after a
 *   later `/compact`. The read is only what is still in context: the newest
 *   summary row, which Letta returns as the oldest row, then the kept
 *   messages. The first kept message is an answer whose prompt is gone.
 * - `fixtures/compaction-history-cloud.handwritten.json` is written by hand,
 *   not captured, to the shape issue #32 records for Letta Cloud: the whole
 *   history, with its summary rows among the messages.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, FileSystem, Logger, Option, Path, pipe, References, Schema, String as Str } from "effect"
import { REPLAY_PAGE_CAP } from "../src/agent/Agent.ts"
import { PAGE_SIZE } from "../src/letta/History.ts"
import { idle, initializeHybrid, initializeV1, isInput, start, type TestClient, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const CONVERSATION = "conv-old"
const resume = { sessionId: CONVERSATION, cwd: "/work" }
const resumeWithReplay = { ...resume, replayFrom: { type: "start" } }

/** A v2 client that presents notices, as Zed does: no quirk applies to its name. */
const initializeV2 = { protocolVersion: 2, info: { name: "some-editor", version: "1.0.0" }, capabilities: {} }
const initializeV1WithNotices = {
  ...initializeV1,
  clientCapabilities: { ...initializeV1.clientCapabilities, session: { notices: {} } }
}

/** A `conversation_messages_list` reply: one page, newest first, that is all of the history. */
const Read = Schema.Struct({
  success: Schema.Boolean,
  messages: Schema.Array(Schema.Record(Schema.String, Schema.Any)),
  has_more: Schema.Boolean,
  next_before: Schema.NullOr(Schema.String)
})
type Read = typeof Read.Type

const fixtureText = (name: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fixtures/${name}`, import.meta.url)))
  }).pipe(Effect.provide(NodeServices.layer))

/** The two real reads of the local backend. */
const local = fixtureText("compaction-history.json").pipe(
  Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ afterAutomatic: Read, afterManual: Read }))))
)
/** The hand-written Letta Cloud read. */
const cloud = fixtureText("compaction-history-cloud.handwritten.json").pipe(
  Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Read)))
)

/** Stored rows, oldest first, as one page of `conversation_messages_list`. */
const stored = (rows: ReadonlyArray<Record<string, unknown>>): Read => ({
  success: true,
  has_more: false,
  next_before: null,
  messages: Arr.reverse(Arr.map(rows, (row) => ({ date: "", ...row })))
})

/** The updates so far, once the test client has recorded everything the server wrote. */
const settled = (client: TestClient) => client.dispatched.pipe(Effect.andThen(client.updates))

const ofSetup = (u: any) =>
  u.sessionUpdate === "available_commands_update" || u.sessionUpdate === "config_option_update" ||
  u.sessionUpdate === "current_mode_update"

/** A v2 `session/resume`: its response and the updates the client had been sent when it arrived. */
const resumed = (client: TestClient, params: unknown = resumeWithReplay) =>
  Effect.gen(function*() {
    const from = (yield* settled(client)).length
    const response = yield* client.request("session/resume", params)
    return { response, before: Arr.filter((yield* client.updates).slice(from), (u) => !ofSetup(u)) }
  })

/** A v1 `session/load`: the updates the client was sent for it. */
const loaded = (client: TestClient) =>
  Effect.gen(function*() {
    const response = yield* client.request("session/load", { ...resume, mcpServers: [] })
    assert.isDefined(response.result)
    return Arr.filter(yield* settled(client), (u) => !ofSetup(u))
  })

/** A server whose conversation has the history `read`, and a client initialized with `initialize`. */
const serving = (read: Read | ((command: any) => Record<string, unknown>), initialize: unknown) =>
  Effect.gen(function*() {
    const fake = yield* Fake.make
    yield* fake.on("conversation_messages_list", typeof read === "function" ? read : () => read)
    const client = yield* start(fake)
    yield* client.request("initialize", initialize)
    return { fake, client }
  })

/** One update as a short label: a compaction by its id, a message update by its kind and id. */
const label = (u: any): string =>
  u.sessionUpdate === "compaction_update"
    ? `compaction ${u.compactionId} ${u.status}`
    : u.messageId !== undefined
    ? `${u.sessionUpdate} ${u.messageId}`
    : u.sessionUpdate === "notice"
    ? `notice ${u.severity}: ${u.title}`
    : u.sessionUpdate
const labels = (updates: ReadonlyArray<any>) => Arr.map(updates, label)

const compactions = (updates: ReadonlyArray<any>) => Arr.filter(updates, (u) => u.sessionUpdate === "compaction_update")

const SUMMARIZED = {
  title: "Earlier messages are not shown",
  description: "Letta Code summarized the earlier messages of this conversation to make room in its context, " +
    "and its history begins at that summary."
}

/**
 * A client's compactions after applying updates as ACP v2 describes: the
 * first update of an id creates the compaction at that place, a later one
 * patches it, and an omitted field is left as it was.
 */
const reduce = (updates: ReadonlyArray<any>) => {
  const held = new Map<string, { id: string; status: string; summary: string | undefined }>()
  for (const u of compactions(updates)) {
    const known = held.get(u.compactionId) ??
      { id: u.compactionId as string, status: "in_progress", summary: undefined }
    if (u.status !== undefined) known.status = u.status
    if (u.summary !== undefined) known.summary = Arr.join(Arr.map(u.summary, (b: any) => b.text as string), "")
    held.set(u.compactionId, known)
  }
  return Arr.fromIterable(held.values())
}

interface Line {
  readonly level: string
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
}

/** Runs `body` with every log line at debug and above collected in `lines` instead of printed. */
const logged = <A, E, R>(body: (lines: ReadonlyArray<Line>) => Effect.Effect<A, E, R>) => {
  const lines: Array<Line> = []
  const collect = Logger.make<unknown, void>(({ fiber, logLevel, message }) => {
    lines.push({
      level: logLevel,
      message: pipe(Arr.isArray(message) ? message : [message], Arr.map((part) => String(part)), Arr.join(" ")),
      annotations: fiber.getRef(References.CurrentLogAnnotations)
    })
  })
  return body(lines).pipe(
    Effect.provide(Logger.layer([collect])),
    Effect.provideService(References.MinimumLogLevel, "Debug")
  )
}

const dropped = (lines: ReadonlyArray<Line>) =>
  Arr.filter(lines, (line) => Str.startsWith(line.message, "Dropped a Letta"))

describe("a history that begins at a compaction (Letta's local backend)", () => {
  it.live("ACP v2: the compaction first, the kept messages, the marker, then that earlier messages are not shown", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const { client } = yield* serving(afterAutomatic, initializeV2)
      const { before, response } = yield* resumed(client)
      assert.isDefined(response.result)
      assert.deepStrictEqual(labels(before), [
        "compaction compaction-ui-msg-6 completed",
        // The first kept message is an answer: its prompt went with the compaction.
        "agent_message ui-msg-2",
        "agent_message_chunk ui-msg-2",
        "user_message f11c080b-49e9-4007-9a6c-dcc1dabc55ee",
        "user_message_chunk f11c080b-49e9-4007-9a6c-dcc1dabc55ee",
        "agent_message ui-msg-4",
        "agent_message_chunk ui-msg-4",
        "user_message 325fcb97-529a-4ec5-96ff-08a7cf366348",
        "user_message_chunk 325fcb97-529a-4ec5-96ff-08a7cf366348",
        "agent_message ui-msg-7",
        "agent_message_chunk ui-msg-7",
        "replay_complete",
        "notice info: Earlier messages are not shown",
        "session_info_update",
        "state_update"
      ])
      // One whole upsert: the status, and the row's summary as the complete summary. Nothing empties it first.
      assert.deepStrictEqual(before[0], {
        sessionUpdate: "compaction_update",
        compactionId: "compaction-ui-msg-6",
        status: "completed",
        summary: [{ type: "text", text: "<redacted>" }]
      })
      assert.deepStrictEqual(before[12], { sessionUpdate: "notice", severity: "info", ...SUMMARIZED })
      // No turn was reported for it: the session is idle before and after.
      assert.deepStrictEqual(before[14], { sessionUpdate: "state_update", state: "idle" })
      assert.deepStrictEqual(Arr.filter(before, (u) => u.sessionUpdate === "state_update").length, 1)
    }))

  it.live("ACP v2: a later /compact is the one compaction its history holds, under that row's id", () =>
    Effect.gen(function*() {
      const { afterManual } = yield* local
      const { client } = yield* serving(afterManual, initializeV2)
      const { before } = yield* resumed(client)
      // The summary row of the automatic compaction before it (`ui-msg-6`) is no longer in the read.
      assert.deepStrictEqual(labels(compactions(before)), ["compaction compaction-ui-msg-11 completed"])
      assert.strictEqual(label(before[0]), "compaction compaction-ui-msg-11 completed")
      assert.deepStrictEqual(labels(before.slice(-4)), [
        "replay_complete",
        "notice info: Earlier messages are not shown",
        "session_info_update",
        "state_update"
      ])
    }))

  it.live("T3 Code: every compaction update has a status, and the notice is a finished tool call after the marker", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const { client } = yield* serving(afterAutomatic, initializeHybrid)
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(Arr.map(compactions(before), (u) => u.status), ["completed"])
      const after = before.slice(
        Option.getOrThrow(Arr.findFirstIndex(before, (u) => u.sessionUpdate === "replay_complete"))
      )
      assert.deepStrictEqual(labels(after).slice(0, 2), ["replay_complete", "tool_call_update"])
      assert.strictEqual(after[1].title, SUMMARIZED.title)
      assert.strictEqual(after[1].status, "completed")
      assert.deepStrictEqual(Arr.filter(before, (u) => u.sessionUpdate === "notice"), [])
    }))

  it.live("ACP v1: a client that presents notices is told once, before the kept messages", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const { client } = yield* serving(afterAutomatic, initializeV1WithNotices)
      const updates = yield* loaded(client)
      assert.deepStrictEqual(labels(updates), [
        "notice info: Earlier messages are not shown",
        "agent_message_chunk ui-msg-2",
        "user_message_chunk f11c080b-49e9-4007-9a6c-dcc1dabc55ee",
        "agent_message_chunk ui-msg-4",
        "user_message_chunk 325fcb97-529a-4ec5-96ff-08a7cf366348",
        "agent_message_chunk ui-msg-7",
        "session_info_update"
      ])
      assert.deepStrictEqual(updates[0], { sessionUpdate: "notice", severity: "info", ...SUMMARIZED })
    }))

  it.live("ACP v1: a client without notices gets the kept messages and nothing else", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const { client } = yield* serving(afterAutomatic, initializeV1)
      assert.deepStrictEqual(labels(yield* loaded(client)), [
        "agent_message_chunk ui-msg-2",
        "user_message_chunk f11c080b-49e9-4007-9a6c-dcc1dabc55ee",
        "agent_message_chunk ui-msg-4",
        "user_message_chunk 325fcb97-529a-4ec5-96ff-08a7cf366348",
        "agent_message_chunk ui-msg-7",
        "session_info_update"
      ])
    }))
})

describe("a whole history with its compactions among the messages (Letta Cloud, hand-written)", () => {
  const message = (n: number) => `message-00000000-0000-4000-8000-${Str.padStart(String(n), 12, "0")}`
  const prompt = (n: number) => `00000000-0000-4000-9000-${Str.padStart(String(n), 12, "0")}`

  it.live("ACP v2: each compaction at its place, before the marker, and nothing is said to be missing", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(yield* cloud, initializeV2)
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(labels(before), [
        `user_message ${prompt(1)}`,
        `user_message_chunk ${prompt(1)}`,
        `agent_message ${message(2)}`,
        `agent_message_chunk ${message(2)}`,
        `user_message ${prompt(2)}`,
        `user_message_chunk ${prompt(2)}`,
        `agent_message ${message(4)}`,
        `agent_message_chunk ${message(4)}`,
        `compaction compaction-${message(5)} completed`,
        `user_message ${prompt(3)}`,
        `user_message_chunk ${prompt(3)}`,
        `agent_message ${message(7)}`,
        `agent_message_chunk ${message(7)}`,
        `compaction compaction-${message(8)} completed`,
        `user_message ${prompt(4)}`,
        `user_message_chunk ${prompt(4)}`,
        `agent_message ${message(10)}`,
        `agent_message_chunk ${message(10)}`,
        "replay_complete",
        "session_info_update",
        "state_update"
      ])
      assert.deepStrictEqual(Arr.map(compactions(before), (u) => u.summary), [
        [{ type: "text", text: "Summary 1" }],
        [{ type: "text", text: "Summary 2" }]
      ])
    }))

  it.live("ACP v1: nothing but the messages, also for a client that presents notices", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(yield* cloud, initializeV1WithNotices)
      const updates = yield* loaded(client)
      assert.deepStrictEqual(
        Arr.dedupe(Arr.map(updates, (u) => u.sessionUpdate as string)),
        ["user_message_chunk", "agent_message_chunk", "session_info_update"]
      )
      assert.strictEqual(updates.length, 9)
    }))
})

describe("a replayed compaction is one compaction, however often it is replayed", () => {
  it.live("replaying twice into an open session gives the same compactionId and one compaction", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(yield* cloud, initializeV2)
      const first = yield* resumed(client)
      const second = yield* resumed(client)
      assert.deepStrictEqual(
        Arr.map(compactions(second.before), (u) => u.compactionId),
        Arr.map(compactions(first.before), (u) => u.compactionId)
      )
      const all = yield* settled(client)
      assert.strictEqual(compactions(all).length, 4)
      assert.deepStrictEqual(reduce(all), [
        {
          id: "compaction-message-00000000-0000-4000-8000-000000000005",
          status: "completed",
          summary: "Summary 1"
        },
        {
          id: "compaction-message-00000000-0000-4000-8000-000000000008",
          status: "completed",
          summary: "Summary 2"
        }
      ])
    }))

  it.live("a later lacp on the same conversation gives the same compactionId", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const ids = Effect.gen(function*() {
        const { client } = yield* serving(afterAutomatic, initializeV2)
        return Arr.map(compactions((yield* resumed(client)).before), (u) => u.compactionId as string)
      })
      assert.deepStrictEqual(yield* ids, ["compaction-ui-msg-6"])
      assert.deepStrictEqual(yield* ids, ["compaction-ui-msg-6"])
    }))

  it.live("a replay leaves a live compaction in progress alone: it ends after the replay, under its own id", () =>
    Effect.gen(function*() {
      const { afterAutomatic } = yield* local
      const { fake, client } = yield* serving(afterAutomatic, initializeV2)
      yield* client.request("session/resume", resume)
      yield* client.request("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
      yield* fake.waitFor(isInput)
      const compaction = (payload: Record<string, unknown>) =>
        fake.emit(Fake.delta(CONVERSATION, { id: "letta-msg-5", run_id: "local-run-3", ...payload }))
      yield* compaction({ message_type: "event_message", event_type: "compaction", seq_id: 1 })
      const opened = yield* client.update((u) => u.sessionUpdate === "compaction_update")
      assert.strictEqual(opened.status, "in_progress")

      // The replay, mid-turn, reports the stored compaction and does not end the live one.
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(labels(compactions(before)), ["compaction compaction-ui-msg-6 completed"])
      assert.deepStrictEqual(before.at(-1), { sessionUpdate: "state_update", state: "running" })

      yield* compaction({ message_type: "summary_message", id: "letta-msg-6", summary: "Live summary", seq_id: 2 })
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      yield* client.update((u) => idle(u) && u.stopReason === "end_turn")
      assert.deepStrictEqual(reduce(yield* settled(client)), [
        { id: opened.compactionId, status: "completed", summary: "Live summary" },
        { id: "compaction-ui-msg-6", status: "completed", summary: "<redacted>" }
      ])
      // Letta's live delta and its stored row share no id: the two cannot be told to be one compaction.
      assert.notStrictEqual(opened.compactionId, "compaction-ui-msg-6")
    }))
})

describe("summary rows lacp cannot use whole", () => {
  const answer = { message_type: "assistant_message", id: "a1", content: "Kept" }

  it.live("a summary row with a null or empty summary is a completed compaction without a summary", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(
        stored([
          { message_type: "user_message", id: "u1", content: "First" },
          { message_type: "summary_message", id: "message-null", summary: null },
          { message_type: "summary_message", id: "message-empty", summary: "" },
          { message_type: "summary_message", id: "message-absent" },
          answer
        ]),
        initializeV2
      )
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(compactions(before), [
        { sessionUpdate: "compaction_update", compactionId: "compaction-message-null", status: "completed" },
        { sessionUpdate: "compaction_update", compactionId: "compaction-message-empty", status: "completed" },
        { sessionUpdate: "compaction_update", compactionId: "compaction-message-absent", status: "completed" }
      ])
    }))

  it.live("the stats of a summary row never become a usage update, whatever its trigger", () =>
    Effect.gen(function*() {
      const stats = { context_tokens_before: 181_234, context_tokens_after: 60_211, context_window: 200_000 }
      const { client } = yield* serving(
        stored([
          { message_type: "user_message", id: "u1", content: "First" },
          {
            message_type: "summary_message",
            id: "s1",
            summary: "S",
            compaction_stats: { ...stats, trigger: "some_new_trigger" }
          },
          { message_type: "summary_message", id: "s2", summary: "S", compaction_stats: { ...stats, trigger: 7 } },
          answer
        ]),
        initializeV2
      )
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(labels(compactions(before)), [
        "compaction compaction-s1 completed",
        "compaction compaction-s2 completed"
      ])
      assert.deepStrictEqual(Arr.filter(before, (u) => u.sessionUpdate === "usage_update"), [])
    }))

  it.live("a summary row without an id is not replayed, and is logged as a row that did not decode", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const { client } = yield* serving(
          stored([{ message_type: "summary_message", summary: "the secret plan" }, answer]),
          initializeV2
        )
        const { before } = yield* resumed(client)
        // Without an id nothing would make it the same compaction in the next replay. Nothing is claimed either.
        assert.deepStrictEqual(labels(before), [
          "agent_message a1",
          "agent_message_chunk a1",
          "replay_complete",
          "session_info_update",
          "state_update"
        ])
        assert.deepStrictEqual(Arr.map(dropped(lines), (line) => line.message), [
          "Dropped a Letta history row of the known message_type \"summary_message\" that did not decode " +
          "(keys: date, message_type, summary)"
        ])
        assert.isFalse(Arr.some(lines, (line) => Str.includes(line.message, "secret plan")))
      })
    ))
})

describe("history rows lacp does not know", () => {
  it.live("are logged once per type per session, at debug, by type and key names only", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const { client } = yield* serving(
          stored([
            { message_type: "system_message", id: "s1", content: "the secret plan" },
            { message_type: "assistant_message", id: "a1", content: "Kept" },
            { message_type: "system_message", id: "s2", content: "hunter2" },
            { message_type: "mystery_message", id: "m1", body: "hunter2" },
            { id: "x1", body: "hunter2" },
            // A row lacp knows that replays as nothing is not one of them.
            { message_type: "assistant_message", id: "a2", content: "" },
            { message_type: "event_message", id: "e1", event_type: "compaction" }
          ]),
          initializeV2
        )
        const first = yield* resumed(client)
        assert.deepStrictEqual(labels(first.before).slice(0, 3), [
          "agent_message a1",
          "agent_message_chunk a1",
          "replay_complete"
        ])
        // The session is open now: a second replay of it logs nothing again.
        yield* resumed(client)

        const noted = dropped(lines)
        assert.deepStrictEqual(Arr.map(noted, (line) => line.message), [
          "Dropped a Letta history row of the unrecognized message_type \"system_message\" " +
          "(keys: content, date, id, message_type)",
          "Dropped a Letta history row of the unrecognized message_type \"mystery_message\" " +
          "(keys: body, date, id, message_type)",
          "Dropped a Letta history row without a message_type (keys: body, date, id)"
        ])
        assert.isTrue(
          Arr.every(noted, (line) => line.level === "Debug" && line.annotations["session"] === CONVERSATION)
        )
        assert.isFalse(
          Arr.some(lines, (line) => Str.includes(line.message, "secret plan") || Str.includes(line.message, "hunter2"))
        )
      })
    ))

  it.live("logs nothing for the rows of a real history", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const { afterAutomatic, afterManual } = yield* local
        const one = yield* serving(afterAutomatic, initializeV2)
        yield* resumed(one.client)
        const two = yield* serving(afterManual, initializeV2)
        yield* resumed(two.client)
        assert.deepStrictEqual(dropped(lines), [])
      })
    ))
})

describe("a history past the replay cap, with compactions in it", () => {
  const cap = REPLAY_PAGE_CAP * PAGE_SIZE
  /** Every 400th row from `m251` on is a summary row; the others are answers. */
  const isSummary = (n: number) => n % 400 === 251
  const row = (n: number) =>
    isSummary(n)
      ? { id: `m${n}`, message_type: "summary_message", summary: `Summary at ${n}`, date: "" }
      : { id: `m${n}`, message_type: "assistant_message", content: `History m${n}`, date: "" }
  /** Answers `conversation_messages_list` for a conversation of `total` rows (`m1` the oldest), a page at a time. */
  const paged = (total: number) => (command: any) => {
    const before: number = command.query.before === undefined ? total + 1 : Number(command.query.before.slice(1))
    const ids = pipe(Arr.range(1, PAGE_SIZE), Arr.map((offset) => before - offset), Arr.filter((n) => n >= 1))
    const oldest = ids.at(-1) ?? 1
    return {
      success: true,
      has_more: oldest > 1,
      next_before: oldest > 1 ? `m${oldest}` : null,
      messages: Arr.map(ids, row)
    }
  }

  it.live("ACP v2: the compactions of the latest rows, the marker, then only the notice of the cut", () =>
    Effect.gen(function*() {
      // The latest 1,000 rows are m251 to m1250: the replay happens to begin at a summary row.
      const { client } = yield* serving(paged(cap + 250), initializeV2)
      const { before } = yield* resumed(client)
      assert.strictEqual(label(before[0]), "compaction compaction-m251 completed")
      assert.deepStrictEqual(labels(compactions(before)), [
        "compaction compaction-m251 completed",
        "compaction compaction-m651 completed",
        "compaction compaction-m1051 completed"
      ])
      // 997 answers, each emptied and then sent, and the three compactions, all before the marker.
      const marker = 2 * (cap - 3) + 3
      assert.strictEqual(label(before[marker - 1]), "agent_message_chunk m1250")
      assert.deepStrictEqual(before.slice(marker), [
        { sessionUpdate: "replay_complete" },
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Older messages are not shown",
          description: `This conversation is longer than its replay: only its latest ${cap} messages were sent.`
        },
        { sessionUpdate: "session_info_update", title: "Earlier work" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("ACP v1: a cut history that begins at a summary row is its chunks and nothing more", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(paged(cap + 250), initializeV1WithNotices)
      const updates = yield* loaded(client)
      assert.deepStrictEqual(
        Arr.dedupe(Arr.map(updates, (u) => u.sessionUpdate as string)),
        ["agent_message_chunk", "session_info_update"]
      )
      assert.strictEqual(updates.length, cap - 3 + 1)
    }))
})

describe("a history without summary rows is replayed as before", () => {
  const rows = stored([
    { message_type: "user_message", id: "row-1", otid: "prompt-1", content: "Question" },
    { message_type: "assistant_message", id: "a1", content: "Answer" }
  ])

  it.live("ACP v2: the messages, the marker, and no compaction or notice", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(rows, initializeV2)
      const { before } = yield* resumed(client)
      assert.deepStrictEqual(before, [
        { sessionUpdate: "user_message", messageId: "prompt-1", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-1", content: { type: "text", text: "Question" } },
        { sessionUpdate: "agent_message", messageId: "a1", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Answer" } },
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "session_info_update", title: "Earlier work" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("ACP v1: the chunks and the title, also for a client that presents notices", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(rows, initializeV1WithNotices)
      assert.deepStrictEqual(yield* loaded(client), [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Question" }, messageId: "prompt-1" },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answer" }, messageId: "a1" },
        { sessionUpdate: "session_info_update", title: "Earlier work" }
      ])
    }))
})
