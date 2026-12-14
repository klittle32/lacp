/**
 * What lacp does with each kind of prompt content (#20).
 *
 * Audio is not taken. Letta Code 0.34.98 accepts an audio part and drops it without a word, so lacp does
 * not advertise the `audio` prompt capability and answers a prompt that has an audio block with `-32602`.
 * Nothing of such a prompt reaches Letta, and the error never carries the media.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Ref, Schema, String as Str } from "effect"
import { idle, initializeHybrid, initializeV1, isInput, start, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { png, wav } from "./helpers/Media.ts"

/** The content of every prompt Letta was sent, in order. */
const sent = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) => Arr.map(Arr.filter(all, isInput) as Array<any>, (c): unknown => c.payload.messages[0].content))
  )

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const audio = (data: string, mimeType = "audio/wav") => ({ type: "audio", data, mimeType })

/** Asserts the answer is the explained rejection, and that it holds nothing of `media`. */
const assertRejected = (reply: any, media: string) =>
  Effect.gen(function*() {
    assert.strictEqual(reply.error?.code, -32602)
    assert.deepStrictEqual(reply.error.data, { contentType: "audio" })
    assert.include(reply.error.message, "Unsupported prompt content: audio")
    assert.include(reply.error.message, "Nothing was sent to the agent")
    assert.isFalse(Str.includes(yield* encodeJson(reply), Str.slice(media, 0, 16)))
  })

describe("prompt content", () => {
  it.live("ACP v2: a prompt with text and audio is rejected whole, and the session carries on", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const init = yield* client.request("initialize", initializeHybrid)
      // Not advertised: a client that checks (Zed) never sends audio.
      assert.deepStrictEqual(init.result.capabilities.session.prompt, { image: {}, embeddedContext: {} })
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const from = (yield* client.updates).length

      const media = wav(120)
      const prompt = [{ type: "text", text: "what is said here?" }, audio(media)]
      yield* assertRejected(yield* client.request("session/prompt", { sessionId, prompt }), media)
      // Not as text, not as a note, not without the audio: nothing was sent, and no turn began.
      assert.deepStrictEqual(yield* sent(fake), [])
      assert.deepStrictEqual((yield* client.updates).slice(from), [])

      // The rejected prompt's idempotency key was not used up.
      const keyed = { sessionId, idempotencyKey: "key-1" }
      yield* assertRejected(yield* client.request("session/prompt", { ...keyed, prompt }), media)
      const next = yield* client.request("session/prompt", { ...keyed, prompt: text("in words then") })
      assert.isString(next.result.messageId)
      assert.deepStrictEqual(yield* sent(fake), ["in words then"])
    }))

  it.live("ACP v1: audio stays unadvertised, and a prompt with it is rejected", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const init = yield* client.request("initialize", initializeV1)
      assert.strictEqual(init.result.protocolVersion, 1)
      assert.deepStrictEqual(init.result.agentCapabilities.promptCapabilities, {
        image: true,
        audio: false,
        embeddedContext: true
      })
      const sessionId = (yield* client.request("session/new", { cwd: "/work", mcpServers: [] })).result
        .sessionId as string
      const media = wav(120)
      yield* assertRejected(yield* client.request("session/prompt", { sessionId, prompt: [audio(media)] }), media)
      assert.deepStrictEqual(yield* sent(fake), [])
    }))

  it.live("audio is rejected alike whatever it holds: malformed, of an unknown type, or large", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const cases = [
        audio("this is not base64 at all, not even nearly!"),
        audio(wav(120), "audio/x-no-such-codec"),
        audio(wav(120), "image/png"),
        // About 2.7 MB of base64: lacp does not read it, so no size makes a difference.
        audio(wav(1_000_000))
      ]
      for (const block of cases) {
        const reply = yield* client.request("session/prompt", { sessionId, prompt: [...text("listen"), block] })
        yield* assertRejected(reply, block.data)
      }
      assert.deepStrictEqual(yield* sent(fake), [])
    }))

  it.live("text, image and embedded context are sent as before", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      /** Runs a turn with `prompt` and returns the content Letta was sent for it. */
      const send = (prompt: ReadonlyArray<unknown>) =>
        Effect.gen(function*() {
          const from = (yield* client.updates).length
          const reply = yield* client.request("session/prompt", { sessionId, prompt })
          assert.isUndefined(reply.error)
          yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
          yield* client.update(idle, from)
          return (yield* sent(fake)).at(-1)
        })

      assert.deepStrictEqual(
        yield* send([{ type: "text", text: "what is this?" }, { type: "image", data: png, mimeType: "image/png" }]),
        [
          { type: "text", text: "what is this?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: png } }
        ]
      )
      assert.strictEqual(
        yield* send([
          { type: "text", text: "see" },
          { type: "resource_link", uri: "file:///work/a.ts", name: "a.ts" },
          { type: "resource", resource: { uri: "file:///work/b.ts", text: "const b = 1" } }
        ]),
        "see\n\n@/work/a.ts\n\n<file path=\"/work/b.ts\">\nconst b = 1\n</file>"
      )
    }))
})
