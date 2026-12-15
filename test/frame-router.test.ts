import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, PubSub } from "effect"
import * as FrameRouter from "../src/letta/FrameRouter.ts"

describe("routing unsolicited frames", () => {
  it.effect("hands off early frames, isolates other sessions and supports multiple subscribers", () =>
    Effect.gen(function*() {
      const router = yield* FrameRouter.make
      const observer = yield* router.subscribe
      const starting = yield* router.watch(Option.none())
      const existing = yield* router.watch(Option.some("a"))
      const other = yield* router.watch(Option.some("b"))
      const send = (conversation_id: string, raw: number) =>
        router.publish({ header: { type: "device_status", conversation_id }, raw })
      yield* send("a", 1)
      yield* starting.bind("a")
      yield* send("b", 2)
      yield* send("a", 3)
      for (const listener of [starting, existing]) {
        assert.strictEqual(yield* PubSub.remaining(listener.subscription), 2)
        assert.strictEqual((yield* PubSub.take(listener.subscription)).raw, 1)
        assert.strictEqual((yield* PubSub.take(listener.subscription)).raw, 3)
      }
      assert.strictEqual(yield* PubSub.remaining(other.subscription), 1)
      assert.strictEqual((yield* PubSub.take(other.subscription)).raw, 2)
      assert.strictEqual(yield* PubSub.remaining(observer), 3)
    }).pipe(Effect.scoped))
})
