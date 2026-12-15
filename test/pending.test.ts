import { assert, describe, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Ref, Schema } from "effect"
import * as Pending from "../src/jsonrpc/Pending.ts"

describe("Pending", () => {
  it.effect("answers a request by its key and forgets it", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const fiber = yield* Effect.forkChild(pending.request("1", Effect.void))
      yield* Effect.yieldNow
      assert.isTrue(yield* pending.succeed("1", "answer"))
      assert.strictEqual(yield* Fiber.join(fiber), "answer")
      assert.isFalse(yield* pending.succeed("1", "again"))
    }))

  it.effect("fails a request by its key", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const fiber = yield* Effect.forkChild(pending.request("1", Effect.void))
      yield* Effect.yieldNow
      assert.isTrue(yield* pending.fail("1", "no"))
      assert.deepStrictEqual(yield* Fiber.await(fiber), Exit.fail("no"))
      assert.isFalse(yield* pending.fail("2", "nothing"))
    }))

  it.effect("a failed send fails the request and forgets its key", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const result = yield* pending.request("1", Effect.fail("unsent")).pipe(Effect.result)
      assert.deepStrictEqual(result._tag, "Failure")
      assert.isFalse(yield* pending.succeed("1", "late"))
    }))

  it.effect("closing fails every outstanding request and every later one", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const first = yield* Effect.forkChild(pending.request("1", Effect.void))
      const second = yield* Effect.forkChild(pending.request("2", Effect.void))
      yield* Effect.yieldNow
      assert.isFalse(yield* pending.isClosed)
      yield* pending.close("gone")
      assert.deepStrictEqual(yield* Fiber.await(first), Exit.fail("gone"))
      assert.deepStrictEqual(yield* Fiber.await(second), Exit.fail("gone"))
      assert.isTrue(yield* pending.isClosed)
      assert.isFalse(yield* pending.succeed("1", "late"))
      assert.deepStrictEqual(yield* pending.closed.pipe(Effect.exit), Exit.fail("gone"))
      // The first close stands.
      yield* pending.close("again")
      assert.deepStrictEqual(yield* pending.closed.pipe(Effect.exit), Exit.fail("gone"))
    }))

  it.effect("a close built before the requests still fails them, as a finalizer does", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const close = pending.close("gone")
      const fiber = yield* Effect.forkChild(pending.request("1", Effect.void))
      yield* Effect.yieldNow
      yield* close
      assert.deepStrictEqual(yield* Fiber.await(fiber), Exit.fail("gone"))
    }))

  it.effect("sends nothing once closed", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const sent = yield* Ref.make(false)
      yield* pending.close("gone")
      const exit = yield* pending.request("1", Ref.set(sent, true)).pipe(Effect.exit)
      assert.deepStrictEqual(exit, Exit.fail("gone"))
      assert.isFalse(yield* Ref.get(sent))
    }))

  it.effect("a second request with an outstanding key is a defect", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const first = yield* Effect.forkChild(pending.request("1", Effect.void))
      yield* Effect.yieldNow
      const exit = yield* pending.request("1", Effect.void).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
      // The first request is untouched by the rejected one.
      assert.isTrue(yield* pending.succeed("1", "answer"))
      assert.strictEqual(yield* Fiber.join(first), "answer")
    }))

  it.effect("an answer that arrived before the close stands", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const fiber = yield* Effect.forkChild(pending.request("1", Effect.void))
      yield* Effect.yieldNow
      // The answer and the close land before the request's fiber runs again.
      assert.isTrue(yield* pending.succeed("1", "answer"))
      yield* pending.close("gone")
      assert.strictEqual(yield* Fiber.join(fiber), "answer")
    }))

  it.effect("a close cannot slip in between a request's check and its registration", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const close = yield* Effect.forkChild(pending.close("gone"))
      const request = yield* Effect.forkChild(pending.request("1", Effect.yieldNow))
      const exit = yield* Fiber.await(request)
      yield* Fiber.join(close)
      // Either the request saw the close, or the close saw the request: never a request nobody will answer.
      assert.deepStrictEqual(exit, Exit.fail("gone"))
    }))

  it.effect("concurrent requests with one key cannot both register", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const first = yield* Effect.forkChild(pending.request("1", Effect.yieldNow))
      const second = yield* Effect.forkChild(pending.request("1", Effect.yieldNow))
      const rejected = yield* Fiber.await(second)
      assert.isTrue(Exit.isFailure(rejected) && Cause.hasDies(rejected.cause))
      // The first request registered and is the one the answer reaches.
      assert.isTrue(yield* pending.succeed("1", "answer"))
      assert.strictEqual(yield* Fiber.join(first), "answer")
    }))

  it.effect("runs the interrupt hook only while the request is outstanding", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const told: Array<string> = []
      const tell = (key: string) => Effect.sync(() => void told.push(key))
      const outstanding = yield* Effect.forkChild(pending.request("1", Effect.void, { onInterrupt: tell("1") }))
      yield* Effect.yieldNow
      yield* Fiber.interrupt(outstanding)
      const answered = yield* Effect.forkChild(pending.request("2", Effect.void, { onInterrupt: tell("2") }))
      yield* Effect.yieldNow
      yield* pending.succeed("2", "done")
      yield* Fiber.join(answered)
      yield* Fiber.interrupt(answered)
      assert.deepStrictEqual(told, ["1"])
      assert.isFalse(yield* pending.succeed("1", "late"))
    }))

  it.effect("forgets the waiter before calling the interruption hook", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const removed = yield* Deferred.make<boolean>()
      const request = yield* pending.request("id", Effect.never, {
        onInterrupt: pending.succeed("id", "late").pipe(
          Effect.flatMap((accepted) => Deferred.succeed(removed, !accepted)),
          Effect.asVoid
        )
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Fiber.interrupt(request)
      assert.isTrue(yield* Deferred.await(removed))
    }))

  it.effect("an answer interrupts a stalled send and survives a subsequent close", () =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const sending = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
      )
      const request = yield* Effect.forkChild(pending.request("id", sending))
      yield* Deferred.await(started)
      assert.isTrue(yield* pending.succeed("id", "answer"))
      yield* pending.close("gone")
      assert.strictEqual(yield* Fiber.join(request), "answer")
      assert.isTrue(yield* Deferred.isDone(stopped))
    }))

  it.effect.prop("only the first terminal event wins and a closed connection never sends", {
    events: Schema.Array(Schema.Literals(["register", "answer", "fail", "interrupt", "close"]))
  }, ({ events }) =>
    Effect.gen(function*() {
      const pending = yield* Pending.make<string>()
      let closed = false
      let sent = 0
      const register = pending.request(
        "id",
        Effect.sync(() => {
          sent++
        })
      ).pipe(Effect.forkChild({ startImmediately: true }))
      let request = yield* register
      let waiting = true
      for (const event of [...events, "close"] as const) {
        if (event === "register") {
          if (waiting) continue
          const before = sent
          request = yield* register
          waiting = !closed
          assert.strictEqual(sent, closed ? before : before + 1)
          if (closed) assert.deepStrictEqual(yield* Fiber.await(request), Exit.fail("gone"))
          continue
        }
        if (event === "answer") assert.strictEqual(yield* pending.succeed("id", "ok"), waiting)
        if (event === "fail") assert.strictEqual(yield* pending.fail("id", "error"), waiting)
        if (event === "close") {
          closed = true
          yield* pending.close("gone")
        }
        if (event === "interrupt") yield* Fiber.interrupt(request)
        if (waiting) {
          const exit = yield* Fiber.await(request)
          if (event === "interrupt") assert.isTrue(Exit.hasInterrupts(exit))
          else {
            assert.deepStrictEqual(
              exit,
              event === "answer" ? Exit.succeed("ok") : Exit.fail(event === "fail" ? "error" : "gone")
            )
          }
        }
        waiting = false
        assert.isFalse(yield* pending.succeed("id", "late"))
      }
    }))
})
