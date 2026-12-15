/**
 * What lacp does with each kind of prompt content (#20).
 *
 * Audio is not taken. Letta Code 0.34.98 accepts an audio part and drops it without a word, so lacp does
 * not advertise the `audio` prompt capability and answers a prompt that has an audio block with `-32602`.
 * Nothing of such a prompt reaches Letta, and the error never carries the media.
 *
 * An image is always sent on, whatever model the session has (#35). Letta Code 0.34.98 decides per model
 * request whether the image goes out, and reports no model's input types to a client, so lacp has nothing
 * to refuse or warn on.
 */
import { NodePath } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Path, Ref, Schema, String as Str } from "effect"
import { toLettaContent } from "../src/agent/Prompt.ts"
import { idle, initializeHybrid, initializeV1, isInput, setupV1, setupV2, start, text } from "./helpers/AcpClient.ts"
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
  it.effect("decodes Windows drive and UNC paths and preserves invalid and non-file links", () =>
    Effect.gen(function*() {
      const content = yield* toLettaContent(
        yield* Path.Path,
        Arr.map(
          ["file:///C:/a%20b%23.txt", "file://server/share/x", "file:///bad%zz", "https://example.com/x"],
          (uri) => ({ type: "resource_link" as const, name: "fixture", uri })
        )
      )
      assert.strictEqual(content, "@C:\\a b#.txt\n\n@\\\\server\\share\\x\n\n@file:///bad%zz\n\n@https://example.com/x")
    }).pipe(Effect.provide(NodePath.layerWin32)))

  it.live("ACP v2: a prompt with text and audio is rejected whole, and the session carries on", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const init = yield* client.request("initialize", initializeHybrid)
      // Not advertised: a client that checks (Zed) never sends audio.
      assert.deepStrictEqual(init.result.capabilities.session.prompt, { image: {}, embeddedContext: {} })
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      // Session setup follows the response. Observe it before checking
      // that the rejected prompt itself produces no updates.
      yield* client.update((u) => u.sessionUpdate === "available_commands_update")
      yield* client.dispatched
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

  /** A prompt of text and an image, and the content Letta is to be sent for it. */
  const pictured = (words: string) => ({
    prompt: [{ type: "text", text: words }, { type: "image", data: png, mimeType: "image/png" }],
    content: [
      { type: "text", text: words },
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } }
    ]
  })

  it.live("ACP v2: an image is sent on whatever the session's model is, also after the model changes", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      /** Runs a turn with `prompt` and returns what the client was sent for it. */
      const run = (prompt: ReadonlyArray<unknown>) =>
        Effect.gen(function*() {
          const from = (yield* client.updates).length
          const reply = yield* client.request("session/prompt", { sessionId, prompt })
          assert.isUndefined(reply.error)
          yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
          yield* client.update(idle, from)
          return (yield* client.updates).slice(from)
        })
      /** Whether a turn told the client anything about its image, besides echoing the prompt. */
      const noticed = (updates: ReadonlyArray<any>) =>
        encodeJson(Arr.filter(updates, (u) => u.sessionUpdate !== "user_message")).pipe(
          Effect.map((wire) => Str.includes(wire, "image") || Str.includes(wire, Str.slice(png, 0, 16)))
        )

      const first = pictured("what is this?")
      assert.isFalse(yield* noticed(yield* run(first.prompt)))

      // Neither model of the fake's catalog says what it takes, as none of Letta Code's does.
      const changed = yield* client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        type: "id",
        value: Fake.BYOK_MODEL
      })
      assert.isUndefined(changed.error)
      const second = pictured("and this?")
      assert.isFalse(yield* noticed(yield* run(second.prompt)))
      // An image alone, too.
      assert.isFalse(yield* noticed(yield* run([first.prompt[1]])))

      assert.deepStrictEqual(yield* sent(fake), [
        first.content,
        second.content,
        [first.content[1]]
      ])
    }))

  it.live("ACP v1: an image is sent on whatever the session's model is, also after the model changes", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      /** Runs a turn with a prompt of `words` and an image. */
      const run = ({ content, prompt }: ReturnType<typeof pictured>) =>
        Effect.gen(function*() {
          const reply = yield* client.request("session/prompt", { sessionId, prompt }).pipe(Effect.forkChild)
          yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content[0]?.text === content[0]?.text)
          yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
          assert.deepStrictEqual((yield* Fiber.join(reply)).result, { stopReason: "end_turn" })
        })
      const first = pictured("what is this?")
      yield* run(first)
      const changed = yield* client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: Fake.BYOK_MODEL
      })
      assert.isUndefined(changed.error)
      const second = pictured("and this?")
      yield* run(second)
      assert.deepStrictEqual(yield* sent(fake), [first.content, second.content])
    }))
})
