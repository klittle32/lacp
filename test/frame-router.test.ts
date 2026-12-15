import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Option, PubSub, Scope } from "effect"
import { startRuntime } from "../src/agent/Runtime.ts"
import * as FrameRouter from "../src/letta/FrameRouter.ts"
import * as Fake from "./helpers/FakeLetta.ts"

describe("routing unsolicited frames", () => {
  it.effect("keeps early status when Letta resolves a different conversation", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("runtime_start", () => ({
        success: true,
        runtime: { agent_id: "agent", conversation_id: "resolved" }
      }))
      const started = yield* startRuntime(fake.connection, yield* Scope.Scope, {
        agentId: "agent",
        conversationId: Option.some("requested"),
        cwd: "/work",
        tools: [],
        mode: Option.none()
      })
      assert.strictEqual(yield* PubSub.remaining(started.subscription), 1)
      const { header } = yield* PubSub.take(started.subscription)
      assert.strictEqual(header.type, "update_device_status")
      assert.strictEqual(header.runtime?.conversation_id, "resolved")
    }).pipe(Effect.scoped))

  it.effect("does not publish twice when the first frame wakes a listener that binds", () =>
    Effect.gen(function*() {
      const router = yield* FrameRouter.make
      const other = yield* router.watch
      yield* other.bind("a")
      const listener = yield* router.watch
      const ready = yield* PubSub.take(listener.subscription).pipe(
        Effect.andThen(listener.bind("a")),
        Effect.forkChild({ startImmediately: true })
      )
      yield* router.publish({ header: { type: "device_status", conversation_id: "a" }, raw: 1 })
      yield* Fiber.join(ready)
      assert.strictEqual(yield* PubSub.remaining(listener.subscription), 0)
      assert.strictEqual(yield* PubSub.remaining(other.subscription), 1)
    }).pipe(Effect.scoped))

  it.effect("hands off early frames, isolates other sessions and supports multiple subscribers", () =>
    Effect.gen(function*() {
      const router = yield* FrameRouter.make
      const observer = yield* router.subscribe
      const starting = yield* router.watch
      const existing = yield* router.watch
      yield* existing.bind("a")
      const other = yield* router.watch
      yield* other.bind("b")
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
