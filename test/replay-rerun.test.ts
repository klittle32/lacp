/**
 * A prompt Letta Code ran again by itself is replayed once (#40).
 *
 * When its server is killed during a turn, Letta Code runs the prompt again at the next `runtime_start`
 * and stores it again: a second user row with an id of its own and the first row's `otid`. A replay sends
 * the prompt where it was first stored, and what both runs left follows it in stored order. Letta also
 * echoes the prompt when it runs it again: the client that was just sent the prompt is not sent it again,
 * and still sees the turn run and end.
 *
 * The row shapes are what Letta Code 0.34.98 stored on its local backend (run, see
 * `spike/durable/test/baseline.test.ts`): the first row holds the prompt's text as a string, the second
 * holds it as parts after Letta's reminders, and what the first run left lies between them. Two prompts
 * with the same text had two `otid`s there.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, pipe, Ref } from "effect"
import { PAGE_SIZE } from "../src/letta/History.ts"
import { idle, initializeHybrid, initializeV1, start, type TestClient } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { png } from "./helpers/Media.ts"

const CONVERSATION = "conv-old"
const place = { sessionId: CONVERSATION, cwd: "/work" }

const textPart = (text: string) => ({ type: "text", text })
const imagePart = { type: "image", source: { type: "base64", media_type: "image/png", data: png } }
const reminder = textPart("<system-reminder>\nCurrent working directory: /work\n</system-reminder>")
const userRow = (id: string, otid: string | undefined, content: unknown) => ({
  message_type: "user_message",
  id,
  ...(otid === undefined ? {} : { otid }),
  date: "",
  content
})
/** The row Letta stores when it runs a prompt again: the prompt as parts, after its reminders. */
const rerunRow = (id: string, otid: string, ...parts: ReadonlyArray<unknown>) => userRow(id, otid, [reminder, ...parts])
const answerRow = (id: string, content = `Answer ${id}`) => ({
  message_type: "assistant_message",
  id,
  date: "",
  content
})
const toolRows = (id: string, call: string) => [
  {
    message_type: "approval_request_message",
    id: `${id}:tool:${call}:request`,
    date: "",
    tool_call: { tool_call_id: call, name: "Bash", arguments: "{\"command\":\"echo hi\"}" }
  },
  {
    message_type: "tool_return_message",
    id: `${id}-return`,
    date: "",
    tool_call_id: call,
    tool_return: "hi\n",
    status: "success"
  }
]

const versions = [
  {
    name: "ACP v1 session/load",
    initialize: initializeV1,
    method: "session/load",
    params: { ...place, mcpServers: [] }
  },
  {
    name: "ACP v2 session/resume",
    initialize: initializeHybrid,
    method: "session/resume",
    params: { ...place, replayFrom: { type: "start" } }
  }
] as const

/** A client on `rows`, and the updates the replay sent it. */
const replayed = (version: typeof versions[number], rows: ReadonlyArray<Record<string, unknown>>) =>
  Effect.gen(function*() {
    const fake = yield* Fake.make
    yield* fake.store(CONVERSATION, rows)
    const client = yield* start(fake)
    yield* client.request("initialize", version.initialize)
    const reply = yield* client.request(version.method, version.params)
    assert.isUndefined(reply.error)
    yield* client.dispatched
    return { fake, client, updates: yield* client.updates }
  })

const block = (content: any): string => (content.type === "text" ? content.text : `[${content.type}]`)

/** What a replay shows, in order: each chunk as `id: content` and each tool call as `id: status`. */
const shown = (updates: ReadonlyArray<any>): ReadonlyArray<string> =>
  Arr.flatMap(
    updates,
    (u): ReadonlyArray<string> =>
      u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"
        ? [`${u.messageId}: ${block(u.content)}`]
        : u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
        ? Arr.map(Arr.fromNullishOr(u.status), (status) => `${u.toolCallId}: ${status}`)
        : []
  )

const userChunks = (updates: ReadonlyArray<any>) => Arr.filter(updates, (u) => u.sessionUpdate === "user_message_chunk")

/** The updates from index `from` on, once the client has recorded every one the server wrote before answering. */
const updatesFrom = (client: TestClient, from: number) =>
  client.request("test/sync").pipe(Effect.andThen(client.updates), Effect.map(Arr.drop(from)))

describe("a prompt Letta stored twice is replayed once", () => {
  for (const version of versions) {
    it.live(`${version.name}: the two rows next to each other, as a kill during the model call leaves them`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", "first"),
          answerRow("ui-msg-2"),
          userRow("ui-msg-3", "prompt-2", "SLOW_ANSWER"),
          rerunRow("ui-msg-4", "prompt-2", textPart("SLOW_ANSWER")),
          answerRow("ui-msg-5", "Slow answer.")
        ])
        assert.deepStrictEqual(shown(updates), [
          "prompt-1: first",
          "ui-msg-2: Answer ui-msg-2",
          "prompt-2: SLOW_ANSWER",
          "ui-msg-5: Slow answer."
        ])
        if (version.method === "session/resume") {
          // The prompt is emptied once and filled once.
          assert.deepStrictEqual(
            Arr.filter(updates, (u) => u.messageId === "prompt-2"),
            [
              { sessionUpdate: "user_message", messageId: "prompt-2", content: [] },
              { sessionUpdate: "user_message_chunk", messageId: "prompt-2", content: textPart("SLOW_ANSWER") }
            ]
          )
        }
      }))

    it.live(`${version.name}: what the first run left stays between the prompt and the second run's output`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", "run it"),
          answerRow("ui-msg-2", "Running it."),
          ...toolRows("ui-msg-3", "call-1"),
          rerunRow("ui-msg-5", "prompt-1", textPart("run it")),
          ...toolRows("ui-msg-6", "call-2"),
          answerRow("ui-msg-8", "Done.")
        ])
        assert.deepStrictEqual(shown(updates), [
          "prompt-1: run it",
          "ui-msg-2: Running it.",
          "call-1: pending",
          "call-1: completed",
          "call-2: pending",
          "call-2: completed",
          "ui-msg-8: Done."
        ])
      }))

    it.live(`${version.name}: the two rows on different pages of the history`, () =>
      Effect.gen(function*() {
        // The newest page begins at the second row, so the first row is the last of the page before it.
        const older = Arr.makeBy(PAGE_SIZE + 9, (n) => answerRow(`old-${n}`))
        const newer = Arr.makeBy(PAGE_SIZE - 1, (n) => answerRow(`new-${n}`))
        const { fake, updates } = yield* replayed(version, [
          ...older,
          userRow("ui-first", "prompt-1", "SLOW_ANSWER"),
          rerunRow("ui-second", "prompt-1", textPart("SLOW_ANSWER")),
          ...newer
        ])
        const pages = pipe(
          yield* Ref.get(fake.commands),
          Arr.filter((c: any) => c.type === "conversation_messages_list" && c.query.limit === PAGE_SIZE),
          Arr.map((c: any): string | undefined => c.query.before)
        )
        assert.deepStrictEqual(pages, [undefined, "ui-second", "old-10"])
        assert.deepStrictEqual(Arr.map(userChunks(updates), (u) => u.messageId), ["prompt-1"])
        const order = shown(updates)
        assert.strictEqual(order.length, older.length + 1 + newer.length)
        assert.deepStrictEqual(order.slice(older.length - 1, older.length + 2), [
          `old-${older.length - 1}: Answer old-${older.length - 1}`,
          "prompt-1: SLOW_ANSWER",
          "new-0: Answer new-0"
        ])
      }))

    it.live(`${version.name}: two prompts with the same text are two prompts`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", [reminder, textPart("hello twice")]),
          answerRow("ui-msg-2"),
          userRow("ui-msg-3", "prompt-2", "hello twice"),
          answerRow("ui-msg-4")
        ])
        assert.deepStrictEqual(shown(updates), [
          "prompt-1: hello twice",
          "ui-msg-2: Answer ui-msg-2",
          "prompt-2: hello twice",
          "ui-msg-4: Answer ui-msg-4"
        ])
      }))

    it.live(`${version.name}: user rows without an otid are all replayed, also with the same text`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", undefined, "again"),
          userRow("ui-msg-2", undefined, "again"),
          userRow("ui-msg-3", "prompt-3", "again"),
          answerRow("ui-msg-4")
        ])
        assert.deepStrictEqual(shown(updates), [
          "ui-msg-1: again",
          "ui-msg-2: again",
          "prompt-3: again",
          "ui-msg-4: Answer ui-msg-4"
        ])
      }))

    it.live(`${version.name}: a prompt of text and an image keeps its chunks, once`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", [textPart("what is this?"), imagePart]),
          rerunRow("ui-msg-2", "prompt-1", textPart("what is this?"), imagePart),
          answerRow("ui-msg-3", "A dot.")
        ])
        assert.deepStrictEqual(Arr.map(userChunks(updates), (u) => u.content), [
          textPart("what is this?"),
          { type: "image", data: png, mimeType: "image/png" }
        ])
        assert.deepStrictEqual(shown(updates), ["prompt-1: what is this?", "prompt-1: [image]", "ui-msg-3: A dot."])
      }))

    it.live(`${version.name}: a first row that shows nothing leaves the prompt to the second`, () =>
      Effect.gen(function*() {
        const { updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", [reminder]),
          rerunRow("ui-msg-2", "prompt-1", textPart("hello")),
          answerRow("ui-msg-3")
        ])
        assert.deepStrictEqual(shown(updates), ["prompt-1: hello", "ui-msg-3: Answer ui-msg-3"])
      }))

    it.live(`${version.name}: Letta's echo of the prompt it runs again is not sent after the replay`, () =>
      Effect.gen(function*() {
        const { fake, client, updates } = yield* replayed(version, [
          userRow("ui-msg-1", "prompt-1", "SLOW_ANSWER"),
          rerunRow("ui-msg-2", "prompt-1", textPart("SLOW_ANSWER"))
        ])
        assert.deepStrictEqual(shown(updates), ["prompt-1: SLOW_ANSWER"])
        const from = updates.length
        // What Letta Code sends when it runs the prompt again: the echo, the answer, the end of the turn.
        yield* fake.emit(Fake.delta(CONVERSATION, {
          message_type: "user_message",
          id: "user-msg-1",
          otid: "prompt-1",
          content: [reminder, textPart("SLOW_ANSWER")]
        }))
        yield* fake.emit(Fake.delta(CONVERSATION, {
          message_type: "assistant_message",
          id: "ui-msg-3",
          run_id: "run-1",
          seq_id: 1,
          content: "Slow answer."
        }))
        yield* client.update((u) => u.sessionUpdate === "agent_message_chunk", from)
        yield* fake.emit(Fake.turnFinished(CONVERSATION))
        if (version.method === "session/resume") {
          yield* client.update((u) => idle(u) && u.stopReason === "end_turn", from)
          // The turn nobody asked for is still reported: running, the answer, idle.
          assert.deepStrictEqual(
            pipe(
              yield* updatesFrom(client, from),
              Arr.filter((u) => u.sessionUpdate === "state_update" || u.sessionUpdate === "agent_message_chunk"),
              Arr.map((u): string => u.state ?? u.content.text),
              // The session's first `idle` follows the replay.
              Arr.dropWhile((state) => state === "idle")
            ),
            ["running", "Slow answer.", "idle"]
          )
        }
        // A prompt the replay did not send, from another controller of the conversation, is still shown.
        const next = (yield* client.updates).length
        yield* fake.emit(Fake.delta(CONVERSATION, {
          message_type: "user_message",
          id: "user-msg-2",
          otid: "prompt-other",
          content: "from elsewhere"
        }))
        yield* client.update((u) => u.sessionUpdate === "user_message_chunk", next)
        assert.deepStrictEqual(shown(yield* updatesFrom(client, from)), [
          "ui-msg-3: Slow answer.",
          "prompt-other: from elsewhere"
        ])
      }))
  }
})
