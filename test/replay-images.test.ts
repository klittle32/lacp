/**
 * The images of a stored prompt in a history replay (#37).
 *
 * A replayed prompt is sent as one chunk for each run of text and each image, in the prompt's order, under
 * the id the live prompt had. An image whose data the history row holds is sent as the image. One the row
 * only refers to is a line of text in its place, so a prompt that was an image alone is never missing from
 * the thread.
 *
 * The row shapes: `base64` is what Letta Code 0.34.98 stores on its local backend (run, see
 * `test/e2e.test.ts`). `url` and `letta` are Letta's API types, read in `@letta-ai/letta-client` 1.12.1
 * and not seen in a run.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, pipe, Ref, Schema, String as Str } from "effect"
import { IMAGE_NOT_IN_HISTORY } from "../src/letta/Translator.ts"
import { idle, initializeHybrid, initializeV1, isInput, start, type TestClient } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { png } from "./helpers/Media.ts"

const CONVERSATION = "conv-old"
const resume = { sessionId: CONVERSATION, cwd: "/work" }
const resumeWithReplay = { ...resume, replayFrom: { type: "start" } }

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/** A 1x1 GIF, base64-encoded: a second image that is not the first. */
const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

const textPart = (text: string) => ({ type: "text", text })
/** An image part as Letta Code's local backend stores it. */
const stored = (data: string, media_type = "image/png") => ({
  type: "image",
  source: { type: "base64", media_type, data }
})
const reminder = (about: string) => textPart(`<system-reminder>\n${about}\n</system-reminder>`)
const userRow = (id: string, otid: string, content: unknown) => ({
  message_type: "user_message",
  id,
  otid,
  date: "",
  content
})
const answerRow = (id: string) => ({ message_type: "assistant_message", id, date: "", content: `Answer ${id}` })

const textBlock = (text: string) => ({ type: "text", text })
const imageBlock = (data: string, mimeType = "image/png") => ({ type: "image", data, mimeType })

const isUser = (u: any) => u.sessionUpdate === "user_message" || u.sessionUpdate === "user_message_chunk"

/** The updates a request added, once the client has recorded all of them. */
const during = (client: TestClient, method: string, params: unknown) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    const reply = yield* client.request(method, params)
    assert.isUndefined(reply.error)
    yield* client.dispatched
    return (yield* client.updates).slice(from)
  })

/**
 * The user messages a client holds after applying updates as ACP v2 describes: a `user_message` with
 * `content` replaces what the message holds, and a chunk appends one block to it.
 */
const userMessages = (updates: ReadonlyArray<any>) => {
  const messages = new Map<string, Array<unknown>>()
  for (const u of Arr.filter(updates, isUser)) {
    const held = messages.get(u.messageId) ?? []
    messages.set(
      u.messageId,
      u.sessionUpdate === "user_message_chunk" ? [...held, u.content] : [...(u.content ?? held)]
    )
  }
  return Arr.map(Arr.fromIterable(messages), ([messageId, content]) => ({ messageId, content }))
}

/** Three stored prompts: text and an image, an image alone (after Letta's reminders), and several images. */
const pictured = [
  userRow("ui-msg-1", "prompt-1", [textPart("what is this?"), stored(png)]),
  answerRow("ui-msg-2"),
  userRow("ui-msg-3", "prompt-2", [reminder("Current working directory: /work"), reminder("More"), stored(png)]),
  answerRow("ui-msg-4"),
  userRow("ui-msg-5", "prompt-3", [
    stored(png),
    textPart("between"),
    stored(gif, "image/gif"),
    textPart("after")
  ]),
  answerRow("ui-msg-6")
]

/** What a client holds of {@link pictured}. */
const picturedMessages = [
  { messageId: "prompt-1", content: [textBlock("what is this?"), imageBlock(png)] },
  { messageId: "prompt-2", content: [imageBlock(png)] },
  {
    messageId: "prompt-3",
    content: [imageBlock(png), textBlock("between"), imageBlock(gif, "image/gif"), textBlock("after")]
  }
]

describe("a replay keeps a stored prompt's images", () => {
  it.live("ACP v2: session/resume replays text and images in order, each prompt emptied once, under its id", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.store(CONVERSATION, pictured)
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      const before = Arr.takeWhile(updates, (u) => u.sessionUpdate !== "replay_complete")
      assert.deepStrictEqual(Arr.filter(before, isUser), [
        { sessionUpdate: "user_message", messageId: "prompt-1", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-1", content: textBlock("what is this?") },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-1", content: imageBlock(png) },
        // An image alone: Letta's reminders before it are dropped, and the prompt is there.
        { sessionUpdate: "user_message", messageId: "prompt-2", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-2", content: imageBlock(png) },
        { sessionUpdate: "user_message", messageId: "prompt-3", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-3", content: imageBlock(png) },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-3", content: textBlock("between") },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-3", content: imageBlock(gif, "image/gif") },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-3", content: textBlock("after") }
      ])
      // Every answer has its prompt before it.
      assert.deepStrictEqual(
        pipe(
          before,
          Arr.filter((u) => Str.endsWith(u.sessionUpdate, "_chunk")),
          Arr.map((u): string => u.messageId),
          Arr.dedupeAdjacent
        ),
        ["prompt-1", "ui-msg-2", "prompt-2", "ui-msg-4", "prompt-3", "ui-msg-6"]
      )
      assert.deepStrictEqual(userMessages(before), picturedMessages)
      // Replayed again to the same client, each prompt is still there once.
      const again = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(userMessages([...updates, ...again]), picturedMessages)
    }))

  it.live("ACP v1: session/load replays the same chunks", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.store(CONVERSATION, pictured)
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      const updates = yield* during(client, "session/load", { ...resume, mcpServers: [] })
      // v1 has no emptying update: the chunks alone.
      assert.deepStrictEqual(
        Arr.map(Arr.filter(updates, isUser), (u) => u.sessionUpdate),
        Arr.makeBy(7, () => "user_message_chunk")
      )
      assert.deepStrictEqual(userMessages(updates), picturedMessages)
    }))

  it.live("a prompt's live echo and its replay are the same message: its id, its blocks, their order", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const prompts = [
        [textBlock("what is this?"), imageBlock(png)],
        [imageBlock(png)],
        [imageBlock(png), textBlock("between"), imageBlock(gif, "image/gif"), textBlock("after")]
      ]
      for (const prompt of prompts) {
        const from = (yield* client.updates).length
        const reply = yield* client.request("session/prompt", { sessionId, prompt })
        assert.isUndefined(reply.error)
        yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
        yield* client.update(idle, from)
      }
      const live = userMessages(yield* client.updates)
      assert.deepStrictEqual(Arr.map(live, (m) => m.content), prompts)

      // Letta stores what it was sent, under the id lacp sent it with.
      const inputs = Arr.filter(yield* Ref.get(fake.commands), isInput) as Array<any>
      yield* fake.store(
        yield* fake.conversation,
        Arr.map(inputs, (c, n) => {
          const message = c.payload.messages[0]
          return userRow(`ui-msg-${n}`, message.client_message_id, message.content)
        })
      )
      const replayed = yield* during(client, "session/resume", {
        sessionId,
        cwd: "/work",
        replayFrom: { type: "start" }
      })
      assert.deepStrictEqual(userMessages(replayed), live)
      assert.deepStrictEqual(userMessages([...(yield* client.updates)]), live)
    }))

  it.live("an image Letta holds another way is sent as what the row has of it, and never as nothing", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const image = (source: unknown) => ({ type: "image", source })
      const shapes: ReadonlyArray<readonly [unknown, unknown]> = [
        // Letta's stored file with its data, with and without a media type.
        [image({ type: "letta", file_id: "file-1", media_type: "image/gif", data: gif }), imageBlock(gif, "image/gif")],
        [image({ type: "letta", file_id: "file-1", data: png }), imageBlock(png)],
        [image({ type: "letta", file_id: "file-1", data: null, media_type: null }), textBlock(IMAGE_NOT_IN_HISTORY)],
        [image({ type: "letta", file_id: "file-1" }), textBlock(IMAGE_NOT_IN_HISTORY)],
        // A URL: the image when the URL holds it, a link when it points to it.
        [image({ type: "url", url: `data:image/png;base64,${png}` }), imageBlock(png)],
        [image({ type: "url", url: "https://example.com/cat.png" }), {
          type: "resource_link",
          uri: "https://example.com/cat.png",
          name: "Image"
        }],
        [image({ type: "url", url: "file:///etc/hosts" }), textBlock(IMAGE_NOT_IN_HISTORY)],
        // Data of no known kind and no media type, a source of another shape, and none at all.
        [image({ type: "base64", data: "AAAA" }), textBlock(IMAGE_NOT_IN_HISTORY)],
        [image({ type: "base64", media_type: 7, data: png }), textBlock(IMAGE_NOT_IN_HISTORY)],
        [image("elided"), textBlock(IMAGE_NOT_IN_HISTORY)],
        [{ type: "image" }, textBlock(IMAGE_NOT_IN_HISTORY)]
      ]
      yield* fake.store(CONVERSATION, Arr.map(shapes, ([part], n) => userRow(`ui-msg-${n}`, `prompt-${n}`, [part])))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(
        userMessages(updates),
        Arr.map(shapes, ([, block], n) => ({ messageId: `prompt-${n}`, content: [block] }))
      )
    }))

  it.live("a reminder next to an image is dropped, whichever side it is on", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.store(CONVERSATION, [
        userRow("ui-msg-1", "prompt-1", [
          reminder("Letta's own context"),
          reminder("This session has additional directories: /other"),
          textPart("look"),
          stored(png),
          reminder("Between the images"),
          stored(gif, "image/gif"),
          reminder("After them")
        ])
      ])
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const updates = yield* during(client, "session/resume", resumeWithReplay)
      assert.deepStrictEqual(userMessages(updates), [{
        messageId: "prompt-1",
        content: [textBlock("look"), imageBlock(png), imageBlock(gif, "image/gif")]
      }])
      assert.isFalse(Str.includes(yield* encodeJson(updates), "system-reminder"))
    }))

  it.live("a user message Letta reports live, from another client of the conversation, is shown with its image", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      yield* client.request("session/resume", resume)
      const from = (yield* client.updates).length
      yield* fake.emit(Fake.delta(CONVERSATION, {
        message_type: "user_message",
        id: "ui-msg-9",
        otid: "elsewhere-1",
        content: [reminder("Letta's own context"), stored(png)]
      }))
      yield* client.update((u) => u.sessionUpdate === "user_message_chunk", from)
      yield* client.dispatched
      assert.deepStrictEqual(Arr.filter((yield* client.updates).slice(from), isUser), [
        { sessionUpdate: "user_message_chunk", messageId: "elsewhere-1", content: imageBlock(png) }
      ])
    }))
})
