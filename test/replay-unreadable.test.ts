/**
 * A history Letta Code cannot return whole (#38).
 *
 * Letta Code 0.34.98 sends no answer over 4 MiB and says nothing when it drops one (run and read, see
 * `test/e2e.test.ts` and `src/letta/Dropped.ts`). The fake drops answers over a size the test sets, the
 * same way: the request is never answered. A page that is dropped is read again in smaller pages, a
 * message that is dropped alone is left out and read past, and the replay says what it left out.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Fiber, Option, pipe, Schema, String as Str } from "effect"
import { REPLAY_PAGE_CAP } from "../src/agent/Agent.ts"
import type { LettaConnection } from "../src/letta/AppServer.ts"
import * as Dropped from "../src/letta/Dropped.ts"
import * as History from "../src/letta/History.ts"
import { initializeHybrid, initializeV1, isInput, sent, start, type TestClient, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const CONVERSATION = "conv-old"
const resume = { sessionId: CONVERSATION, cwd: "/work" }
const resumeWithReplay = { ...resume, replayFrom: { type: "start" } }

/** The largest answer the fake sends, in characters of JSON, and a text no answer can hold. */
const FRAME = 4000
const TOO_LARGE = Str.repeat("x", FRAME)

/** A short wait for a dropped answer: the fake answers at once or never. */
const config = { droppedAnswerGrace: Option.some(Duration.millis(20)) }

const id = (n: number) => `ui-msg-${n}`
const prompt = (n: number, content: string = `Prompt ${n}`) => ({
  message_type: "user_message",
  id: id(n),
  otid: `prompt-${n}`,
  date: "",
  content
})
const answer = (n: number, content: string = `Answer ${n}`) => ({
  message_type: "assistant_message",
  id: id(n),
  date: "",
  content
})
/** A prompt Letta cannot return: its row alone is over the frame. */
const unreadable = (n: number) => prompt(n, TOO_LARGE)
const summary = (n: number) => ({ message_type: "summary_message", id: id(n), date: "", summary: `Summary ${n}` })

/** A v2 client that presents notices: no quirk applies to its name. */
const initializeV2 = { protocolVersion: 2, info: { name: "some-editor", version: "1.0.0" }, capabilities: {} }
const initializeV1WithNotices = {
  ...initializeV1,
  clientCapabilities: { ...initializeV1.clientCapabilities, session: { notices: {} } }
}

const serving = (rows: ReadonlyArray<Record<string, unknown>>, initialize: unknown) =>
  Effect.gen(function*() {
    const fake = yield* Fake.make
    yield* fake.store(CONVERSATION, rows)
    yield* fake.limitFrames(FRAME)
    const client = yield* start(fake, config)
    yield* client.request("initialize", initialize)
    return { fake, client }
  })

/** What follows a session's setup, whatever its history. */
const SETUP = [
  "available_commands_update",
  "config_option_update",
  "current_mode_update",
  "session_info_update",
  "state_update"
]
const ofSetup = (u: any) => Arr.contains(SETUP, u.sessionUpdate)

/** The updates a request added, once the client has recorded all of them, and its response. */
const during = (client: TestClient, method: string, params: unknown) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    const response = yield* client.request(method, params)
    assert.isUndefined(response.error)
    yield* client.dispatched
    return Arr.filter((yield* client.updates).slice(from), (u) => !ofSetup(u))
  })

/** One update as a short label. */
const label = (u: any): string =>
  u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"
    ? u.content.text
    : u.sessionUpdate === "user_message" || u.sessionUpdate === "agent_message"
    ? `empty ${u.messageId}`
    : u.sessionUpdate === "notice"
    ? `notice ${u.severity}: ${u.title}`
    : u.sessionUpdate === "compaction_update"
    ? `compaction ${u.status}`
    : u.sessionUpdate

/** The texts of the replayed messages, in order. */
const texts = (updates: ReadonlyArray<any>) =>
  pipe(
    updates,
    Arr.filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"),
    Arr.map((u): string => u.content.text)
  )

const notices = (updates: ReadonlyArray<any>) => Arr.filter(updates, (u) => u.sessionUpdate === "notice")

/** The `limit` and `before` of every history page asked for so far. */
const pagesAsked = (fake: Fake.FakeLetta) =>
  Effect.map(
    sent(fake, "conversation_messages_list"),
    Arr.map((c): string => `${c.query.limit}${c.query.before === undefined ? "" : ` before ${c.query.before}`}`)
  )

/** A turn on the session, to its end: the session is usable. */
const turn = (fake: Fake.FakeLetta, client: TestClient) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    const prompted = yield* client.start("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
    yield* fake.waitFor(isInput)
    yield* fake.emit(Fake.delta(CONVERSATION, { message_type: "assistant_message", id: "live", content: "Live" }))
    yield* fake.emit(Fake.turnFinished(CONVERSATION))
    assert.isUndefined((yield* prompted.response).error)
    yield* client.update((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "Live", from)
    return texts((yield* client.updates).slice(from))
  })

const GAP = "notice warning: Some messages are not shown"

describe("a history page Letta drops is read in smaller pages", () => {
  it.live("ACP v2: a page over the frame is asked for again with fewer rows, and nothing is missing", () =>
    Effect.gen(function*() {
      // 60 rows of about 90 characters: all of them are over the frame, 40 of them are not.
      const rows = Arr.map(Arr.range(1, 60), (n) => n % 2 === 1 ? prompt(n) : answer(n))
      const { client, fake } = yield* serving(rows, initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(
        texts(updates),
        Arr.map(Arr.range(1, 60), (n) => n % 2 === 1 ? `Prompt ${n}` : `Answer ${n}`)
      )
      // The marker, and no gap: all of it was read.
      assert.strictEqual(updates.at(-1)?.sessionUpdate, "replay_complete")
      assert.deepStrictEqual(notices(updates), [])
      // 100 is dropped, and what it asked for is read 10 at a time.
      assert.deepStrictEqual(yield* pagesAsked(fake), [
        "100",
        "10",
        "10 before ui-msg-51",
        "10 before ui-msg-41",
        "10 before ui-msg-31",
        "10 before ui-msg-21",
        "10 before ui-msg-11"
      ])
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])
    }))

  it.live("ACP v1: session/load replays the same history", () =>
    Effect.gen(function*() {
      const rows = Arr.map(Arr.range(1, 60), (n) => n % 2 === 1 ? prompt(n) : answer(n))
      const { client } = yield* serving(rows, initializeV1WithNotices)
      const updates = yield* during(client, "session/load", { ...resume, mcpServers: [] })
      assert.deepStrictEqual(
        texts(updates),
        Arr.map(Arr.range(1, 60), (n) => n % 2 === 1 ? `Prompt ${n}` : `Answer ${n}`)
      )
      assert.deepStrictEqual(notices(updates), [])
    }))
})

describe("a message Letta cannot return is left out and the rest is replayed", () => {
  const around = [prompt(1), answer(2), prompt(3), answer(4), unreadable(5), answer(6), prompt(7), answer(8)]

  it.live("ACP v2: one in the middle: the messages around it in order, each emptied once, and the gap after the marker", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* serving(around, initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(Arr.map(updates, label), [
        "empty prompt-1",
        "Prompt 1",
        "empty ui-msg-2",
        "Answer 2",
        "empty prompt-3",
        "Prompt 3",
        "empty ui-msg-4",
        "Answer 4",
        "empty ui-msg-6",
        "Answer 6",
        "empty prompt-7",
        "Prompt 7",
        "empty ui-msg-8",
        "Answer 8",
        "replay_complete",
        GAP
      ])
      const [gap] = notices(updates)
      assert.include(gap.description, "did not return one message")
      assert.include(gap.description, "4 MiB")
      // Nothing of the message reaches the client or the fake's answers.
      assert.isFalse(Str.includes(yield* encode(updates), "xxxx"))
      // Down to the row alone, then past it by its id, which the conversation's record lists.
      // Three pages are dropped for it, and no page is asked for twice.
      assert.deepStrictEqual(yield* pagesAsked(fake), [
        "100",
        "10",
        "1",
        "1 before ui-msg-8",
        "1 before ui-msg-7",
        "1 before ui-msg-6",
        "1 before ui-msg-5",
        "1 before ui-msg-4",
        "1 before ui-msg-3",
        "1 before ui-msg-2"
      ])
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])
    }))

  it.live("ACP v1: a client that presents notices is told at the message's place", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* serving(around, initializeV1WithNotices)
      const updates = yield* during(client, "session/load", { ...resume, mcpServers: [] })
      assert.deepStrictEqual(Arr.map(updates, label), [
        "Prompt 1",
        "Answer 2",
        "Prompt 3",
        "Answer 4",
        "notice warning: A message could not be loaded",
        "Answer 6",
        "Prompt 7",
        "Answer 8"
      ])
      assert.include(notices(updates)[0].description, "4 MiB")
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])
    }))

  it.live("ACP v1: a client without notices is sent the rest, and the load succeeds", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(around, initializeV1)
      const updates = yield* during(client, "session/load", { ...resume, mcpServers: [] })
      assert.deepStrictEqual(Arr.map(updates, label), [
        "Prompt 1",
        "Answer 2",
        "Prompt 3",
        "Answer 4",
        "Answer 6",
        "Prompt 7",
        "Answer 8"
      ])
    }))

  it.live("T3 Code: the gap is a finished tool call after the marker", () =>
    Effect.gen(function*() {
      const { client } = yield* serving(around, initializeHybrid)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      const marker = Option.getOrThrow(Arr.findFirstIndex(updates, (u) => u.sessionUpdate === "replay_complete"))
      assert.deepStrictEqual(notices(updates), [])
      const after = updates.slice(marker + 1)
      assert.lengthOf(after, 1)
      assert.strictEqual(after[0].sessionUpdate, "tool_call_update")
      assert.strictEqual(after[0].title, "Some messages are not shown")
    }))

  it.live("the oldest message: the history begins after it", () =>
    Effect.gen(function*() {
      const { client } = yield* serving([unreadable(1), answer(2), prompt(3), answer(4)], initializeV1WithNotices)
      const updates = yield* during(client, "session/load", { ...resume, mcpServers: [] })
      assert.deepStrictEqual(Arr.map(updates, label), [
        "notice warning: A message could not be loaded",
        "Answer 2",
        "Prompt 3",
        "Answer 4"
      ])
    }))

  it.live("the newest message: the history ends before it", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* serving([prompt(1), answer(2), unreadable(3)], initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(Arr.map(updates, label), [
        "empty prompt-1",
        "Prompt 1",
        "empty ui-msg-2",
        "Answer 2",
        "replay_complete",
        GAP
      ])
      assert.deepStrictEqual(yield* pagesAsked(fake), ["100", "10", "1", "1 before ui-msg-3", "1 before ui-msg-2"])
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])
    }))

  it.live("several, two of them next to each other: each place is named once, and the gap counts them", () =>
    Effect.gen(function*() {
      const rows = [prompt(1), unreadable(2), unreadable(3), answer(4), prompt(5), unreadable(6), answer(7)]
      const v1 = yield* serving(rows, initializeV1WithNotices)
      assert.deepStrictEqual(
        Arr.map(yield* during(v1.client, "session/load", { ...resume, mcpServers: [] }), label),
        [
          "Prompt 1",
          "notice warning: 2 messages could not be loaded",
          "Answer 4",
          "Prompt 5",
          "notice warning: A message could not be loaded",
          "Answer 7"
        ]
      )
      const v2 = yield* serving(rows, initializeV2)
      const updates = yield* during(v2.client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(texts(updates), ["Prompt 1", "Answer 4", "Prompt 5", "Answer 7"])
      assert.deepStrictEqual(Arr.map(notices(updates), label), [GAP])
      assert.include(notices(updates)[0].description, "did not return 3 messages")
    }))

  it.live("every message: nothing is replayed, the replay says so, and the session runs", () =>
    Effect.gen(function*() {
      const rows = [unreadable(1), unreadable(2), unreadable(3)]
      const { client, fake } = yield* serving(rows, initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(Arr.map(updates, label), ["replay_complete", GAP])
      assert.include(notices(updates)[0].description, "did not return 3 messages")
      assert.notInclude(notices(updates)[0].description, "could not be read either")
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])

      const v1 = yield* serving(rows, initializeV1WithNotices)
      assert.deepStrictEqual(
        Arr.map(yield* during(v1.client, "session/load", { ...resume, mcpServers: [] }), label),
        ["notice warning: 3 messages could not be loaded"]
      )
    }))

  it.live("a message stored as several rows: the rows of the message read last are passed first", () =>
    Effect.gen(function*() {
      // As the local backend stores an approval: a row whose id begins with its message's.
      const approval = {
        message_type: "approval_request_message",
        id: "ui-msg-3:tool:call-1:request",
        date: "",
        tool_call: { tool_call_id: "call-1", name: "Read", arguments: "{}" }
      }
      const { client, fake } = yield* serving([prompt(1), unreadable(2), approval, answer(4)], initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(texts(updates), ["Prompt 1", "Answer 4"])
      assert.include(notices(updates)[0].description, "did not return one message")
      // `ui-msg-3` is no row's id: Letta answers from the newest row, which is not taken twice.
      assert.deepStrictEqual((yield* pagesAsked(fake)).slice(-3), [
        "1 before ui-msg-3:tool:call-1:request",
        "1 before ui-msg-3",
        "1 before ui-msg-2"
      ])
    }))
})

describe("a message Letta cannot return, next to a compaction's summary", () => {
  it.live("after the summary: the history still begins at the summary, and both are said", () =>
    Effect.gen(function*() {
      const rows = [summary(1), unreadable(2), answer(3)]
      const v2 = yield* serving(rows, initializeV2)
      const updates = yield* during(v2.client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(Arr.map(updates, label), [
        "compaction completed",
        "empty ui-msg-3",
        "Answer 3",
        "replay_complete",
        GAP
      ])
      const v1 = yield* serving(rows, initializeV1WithNotices)
      assert.deepStrictEqual(
        Arr.map(yield* during(v1.client, "session/load", { ...resume, mcpServers: [] }), label),
        [
          "notice info: Earlier messages are not shown",
          "notice warning: A message could not be loaded",
          "Answer 3"
        ]
      )
    }))

  it.live("before the summary: the compaction is replayed at its place, after the missing message", () =>
    Effect.gen(function*() {
      const rows = [unreadable(1), summary(2), answer(3)]
      const v2 = yield* serving(rows, initializeV2)
      assert.deepStrictEqual(Arr.map(yield* during(v2.client, "session/resume", resumeWithReplay), label), [
        "compaction completed",
        "empty ui-msg-3",
        "Answer 3",
        "replay_complete",
        GAP
      ])
      // The history does not begin at the summary: a message came before it.
      const v1 = yield* serving(rows, initializeV1WithNotices)
      assert.deepStrictEqual(
        Arr.map(yield* during(v1.client, "session/load", { ...resume, mcpServers: [] }), label),
        ["notice warning: A message could not be loaded", "Answer 3"]
      )
    }))
})

describe("a message Letta cannot return and gives no way past", () => {
  /** A conversation whose record does not list its messages' ids. */
  const unlisted = (fake: Fake.FakeLetta) =>
    fake.on("conversation_retrieve", () => ({
      success: true,
      conversation: { id: CONVERSATION, agent_id: Fake.AGENT_ID, summary: "Earlier work" }
    }))

  it.live("the replay begins after it and says that older messages could not be loaded", () =>
    Effect.gen(function*() {
      const rows = [prompt(1), answer(2), unreadable(3), answer(4), prompt(5), answer(6)]
      const fake = yield* Fake.make
      yield* fake.store(CONVERSATION, rows)
      yield* fake.limitFrames(FRAME)
      yield* unlisted(fake)
      const client = yield* start(fake, config)
      yield* client.request("initialize", initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(Arr.map(updates, label), [
        "empty ui-msg-4",
        "Answer 4",
        "empty prompt-5",
        "Prompt 5",
        "empty ui-msg-6",
        "Answer 6",
        "replay_complete",
        GAP
      ])
      assert.include(
        notices(updates)[0].description,
        "The messages before the oldest of them could not be read either."
      )
      assert.deepStrictEqual(yield* turn(fake, client), ["Live"])
    }))

  it.live("ACP v1: the notice is at the start of what was loaded", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.store(CONVERSATION, [prompt(1), unreadable(2), answer(3)])
      yield* fake.limitFrames(FRAME)
      yield* unlisted(fake)
      const client = yield* start(fake, config)
      yield* client.request("initialize", initializeV1WithNotices)
      assert.deepStrictEqual(
        Arr.map(yield* during(client, "session/load", { ...resume, mcpServers: [] }), label),
        ["notice warning: Older messages could not be loaded", "Answer 3"]
      )
    }))

  it.live("more of them next to each other than lacp tries ids for: the replay begins after them", () =>
    Effect.gen(function*() {
      const rows = [prompt(1), ...Arr.map(Arr.range(2, 13), unreadable), answer(14)]
      const { client } = yield* serving(rows, initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(texts(updates), ["Answer 14"])
      assert.include(notices(updates)[0].description, "could not be read either")
    }))
})

describe("a long history with a message Letta cannot return", () => {
  it.live("the latest messages are replayed around it, and the gap says both things", () =>
    Effect.gen(function*() {
      const cap = REPLAY_PAGE_CAP * History.PAGE_SIZE
      const total = cap + 20
      // Short rows: a page of 100 fits the frame, and so does the list of ids.
      const fake = yield* Fake.make
      const missing = total - 150
      yield* fake.store(
        CONVERSATION,
        Arr.map(Arr.range(1, total), (n) => n === missing ? prompt(n, Str.repeat("x", 40_000)) : answer(n, `A${n}`))
      )
      yield* fake.limitFrames(30_000)
      const client = yield* start(fake, config)
      yield* client.request("initialize", initializeV2)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      // The latest 1000 rows that could be read, in order, none twice.
      const expected = pipe(
        Arr.range(total - cap, total),
        Arr.filter((n) => n !== missing),
        Arr.map((n) => `A${n}`)
      )
      assert.deepStrictEqual(texts(updates), expected)
      const [gap] = notices(updates)
      assert.include(gap.description, "did not return one message")
      assert.include(gap.description, `only its latest ${cap} messages were sent`)
    }))
})

describe("session/list when Letta drops a page of conversations", () => {
  const conversations = (count: number) =>
    Arr.map(Arr.range(1, count), (n) => ({
      id: `conv-${n}`,
      agent_id: Fake.AGENT_ID,
      summary: `Conversation ${n}`,
      last_message_at: "2026-10-15T10:00:00Z",
      in_context_message_ids: Arr.map(Arr.range(1, 30), id)
    }))

  it.live("asks for fewer conversations, and gives the cursor for the rest", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.limitFrames(FRAME)
      yield* fake.on("conversation_list", (command: any) => ({
        success: true,
        conversations: Arr.take(conversations(50), command.query.limit)
      }))
      const client = yield* start(fake, config)
      yield* client.request("initialize", initializeV2)
      const listed = yield* client.request("session/list", {})
      assert.deepStrictEqual(
        Arr.map(listed.result.sessions, (s: any): string => s.sessionId),
        ["conv-1", "conv-2", "conv-3", "conv-4", "conv-5"]
      )
      assert.strictEqual(listed.result.nextCursor, "conv-5")
      assert.deepStrictEqual(
        Arr.map(yield* sent(fake, "conversation_list"), (c): number => c.query.limit),
        [50, 5]
      )
    }))

  it.live("fails with what is known when one conversation's record is too large", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.limitFrames(FRAME)
      yield* fake.on("conversation_list", () => ({
        success: true,
        conversations: [{ id: "conv-1", agent_id: Fake.AGENT_ID, summary: TOO_LARGE }]
      }))
      const client = yield* start(fake, config)
      yield* client.request("initialize", initializeV2)
      const listed = yield* client.request("session/list", {})
      assert.include(listed.error?.message, "sent no list of conversations")
    }))
})

describe("an answer Letta dropped, and one that is late", () => {
  const Reply = Schema.Struct({ success: Schema.optional(Schema.Boolean), messages: Schema.Array(Schema.Unknown) })
  const list = (conn: LettaConnection) =>
    conn.call(
      (request_id) => ({ type: "conversation_messages_list", request_id, conversation_id: CONVERSATION }),
      Reply
    )

  it.live("an answer is returned, however long it takes, while the App Server answers nothing else", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      // Neither request is answered for a while: nothing says the first was dropped.
      const held = yield* fake.gate("conversation_messages_list")
      const info = yield* fake.gate("app_server_info")
      const waiting = yield* Dropped.orDropped(fake.connection, Duration.millis(1), list(fake.connection)).pipe(
        Effect.forkChild
      )
      yield* held.entered
      yield* info.entered
      yield* Effect.sleep("50 millis")
      assert.isUndefined(waiting.pollUnsafe())
      yield* held.open
      assert.isTrue(Option.isSome(yield* Fiber.join(waiting)))
    }))

  it.live("an answer that trails the next request's by less than the grace is returned", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const held = yield* fake.gate("conversation_messages_list")
      const waiting = yield* Dropped.orDropped(fake.connection, Duration.seconds(30), list(fake.connection)).pipe(
        Effect.forkChild
      )
      yield* held.entered
      yield* fake.waitFor((c) => c.type === "app_server_info")
      yield* held.open
      assert.isTrue(Option.isSome(yield* Fiber.join(waiting)))
    }))

  it.live("no answer once the next request was answered and the grace has passed: dropped, and the call is given up", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const interrupted = { call: false }
      yield* fake.on(
        "conversation_messages_list",
        () => Effect.onInterrupt(Effect.never, () => Effect.sync(() => void (interrupted.call = true)))
      )
      assert.isTrue(
        Option.isNone(yield* Dropped.orDropped(fake.connection, Duration.millis(10), list(fake.connection)))
      )
      assert.isTrue(interrupted.call)
      // The page's request went out before the one that tells.
      assert.deepStrictEqual(
        Arr.map(yield* sent(fake, "conversation_messages_list"), (c): string => c.type).concat(
          Arr.map(yield* sent(fake, "app_server_info"), (c): string => c.type)
        ),
        ["conversation_messages_list", "app_server_info"]
      )
    }))

  it("waits less on the local backend than on one that asks a remote server", () => {
    const on = (backend: string) =>
      ({ info: { backend, letta_code_version: "0", protocol_version: 1 } }) as LettaConnection
    assert.strictEqual(Duration.toMillis(Dropped.graceOf(on("local"), Option.none())), 2000)
    assert.strictEqual(Duration.toMillis(Dropped.graceOf(on("cloud"), Option.none())), 10_000)
    assert.strictEqual(Duration.toMillis(Dropped.graceOf(on("cloud"), Option.some(Duration.millis(5)))), 5)
  })
})

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
