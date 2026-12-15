import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schema,
  Scope,
  Sink,
  Stdio,
  Stream,
  String as Str
} from "effect"
import { TestClock } from "effect/testing"
import * as Method from "../src/jsonrpc/Method.ts"
import { afterResponse, JsonRpcPeer } from "../src/jsonrpc/Peer.ts"
import { Transport } from "../src/jsonrpc/Transport.ts"

const Ask = Method.request("ask", Schema.Void, Schema.String)
const Slow = Method.request("slow", Schema.Struct({}), Schema.Struct({}))
const Note = Method.notification("note", Schema.Struct({ n: Schema.Int }))
const encoder = new TextEncoder()

// The sink signals entry before attempting the write. No line can complete until released.
const gated = Effect.gen(function*() {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const entered = yield* Deferred.make<void>()
  const gate = yield* Deferred.make<void>()
  const ended = yield* Deferred.make<void>()
  const written: Array<string> = []
  const stdio = Stdio.layerTest({
    stdin: Stream.fromQueue(input).pipe(Stream.onEnd(Deferred.succeed(ended, undefined))),
    stdout: () => Sink.forEach((line) =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.andThen(Effect.sync(() => void written.push(String(line))))
      )
    )
  })
  const scope = yield* Scope.make()
  const close = Scope.close(scope, Exit.void)
  const release = Deferred.succeed(gate, undefined)
  yield* Effect.addFinalizer(() => release.pipe(Effect.andThen(close)))
  const context = yield* Layer.build(JsonRpcPeer.layer.pipe(
    Layer.provideMerge(Transport.layerStdio),
    Layer.provide(stdio)
  )).pipe(Scope.provide(scope))
  const peer = Context.get(context, JsonRpcPeer)
  const transport = Context.get(context, Transport)
  const feed = (line: string) => Queue.offer(input, encoder.encode(`${line}\n`))
  const send = (line: string) => transport.send(line).pipe(Effect.forkChild({ startImmediately: true }))
  const fill = Effect.forEach(Arr.range(1, 64), (i) => send(String(i)))
  return {
    peer,
    close,
    abort: Scope.close(scope, Exit.fail("abort")),
    transport,
    feed,
    send,
    fill,
    written,
    release,
    gate,
    entered: Deferred.await(entered),
    ended: Deferred.await(ended),
    failInput: Queue.failCause(input, Cause.die("broken stdin")),
    eof: Queue.end(input)
  }
})

describe("stdio transport", () => {
  for (const batch of [false, true]) {
    for (const fails of [false, true]) {
      it.effect(`runs follow-ups only after the ${batch ? "batch" : "single reply"} reaches stdout (${fails ? "failure" : "success"})`, () =>
        Effect.gen(function*() {
          const { close, entered, feed, gate, peer, release, written } = yield* gated
          const completed = yield* Deferred.make<void>()
          const calls: Array<number> = []
          const echo = Method.request("echo", Schema.Struct({ n: Schema.Int }), Schema.Int)
          const serving = yield* Effect.forkChild(peer.serve(Method.router([
            Method.handle(echo, ({ n }) =>
              afterResponse(Effect.gen(function*() {
                calls.push(n)
                if (calls.length === (batch ? 2 : 1)) yield* Deferred.succeed(completed, undefined)
              })).pipe(Effect.as(n)))
          ])))
          const request = (n: number) => ({ jsonrpc: "2.0", id: n, method: "echo", params: { n } })
          yield* feed(
            yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
              batch ? [request(1), request(2)] : request(1)
            )
          )
          yield* entered
          assert.deepStrictEqual(calls, [])
          if (fails) {
            yield* Deferred.die(gate, "closed pipe")
            yield* Fiber.join(serving)
            yield* close
            assert.deepStrictEqual(calls, [])
            assert.deepStrictEqual(written, [])
          } else {
            yield* release
            yield* Deferred.await(completed)
            assert.strictEqual(written.length, 1)
            assert.deepStrictEqual(calls, batch ? [1, 2] : [1])
          }
        }))
    }
  }

  it.effect("closes registration when the handler returns, even for a child that outlives it", () =>
    Effect.gen(function*() {
      const { entered, feed, peer, release } = yield* gated
      const scope = yield* Effect.scope
      const registered = yield* Deferred.make<void>()
      const dispatched = yield* Deferred.make<void>()
      const calls: Array<string> = []
      const record = (label: string) => afterResponse(Effect.sync(() => void calls.push(label)))
      const echo = Method.request("echo", Schema.Struct({ n: Schema.Int }), Schema.Int)
      yield* Effect.forkChild(peer.serve(Method.router([
        Method.handle(echo, ({ n }) => Effect.gen(function*() {
          if (n === 1) {
            yield* record("handler")
            yield* entered.pipe(
              Effect.andThen(record("child")),
              Effect.andThen(Deferred.succeed(registered, undefined)),
              Effect.forkIn(scope)
            )
          } else {
            // The second reply dispatches after all follow-ups on the first.
            yield* afterResponse(Deferred.succeed(dispatched, undefined).pipe(Effect.asVoid))
          }
          return n
        }))
      ])))
      yield* feed(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          Arr.map([1, 2], (n) => ({ jsonrpc: "2.0", id: n, method: "echo", params: { n } }))
        )
      )
      yield* Deferred.await(registered)
      yield* release
      yield* Deferred.await(dispatched)
      assert.deepStrictEqual(calls, ["handler"])
    }))

  it.effect("distinguishes a rejected output offer from encoding failure", () =>
    Effect.gen(function*() {
      const input = yield* Queue.unbounded<string, Cause.Done>()
      const output = yield* Queue.bounded<string>(1)
      const context = yield* Layer.build(
        JsonRpcPeer.layer.pipe(Layer.provide(Transport.layerQueues({ input, output })))
      )
      const peer = Context.get(context, JsonRpcPeer)
      yield* Queue.offer(output, "full")
      const waiting = yield* peer.request(Ask, undefined).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true })
      )
      yield* Queue.shutdown(output)
      assert.strictEqual((yield* Fiber.join(waiting)).message, "Connection closed")
      assert.strictEqual((yield* Effect.flip(peer.request(Ask, undefined))).message, "Connection closed")
    }))

  it.effect("drains accepted lines in FIFO order on clean EOF", () =>
    Effect.gen(function*() {
      const { close, entered, eof, peer, release, send, written } = yield* gated
      const serving = yield* Effect.forkChild(peer.serve(Method.router([])))
      const first = yield* send("a")
      yield* entered
      const second = yield* send("b")
      const third = yield* send("c")
      yield* eof
      yield* Fiber.join(serving)
      const closing = yield* close.pipe(Effect.forkChild({ startImmediately: true }))
      assert.isUndefined(first.pollUnsafe())
      assert.isUndefined(closing.pollUnsafe())
      yield* release
      yield* Fiber.join(closing)
      for (const fiber of [first, second, third]) yield* Fiber.join(fiber)
      assert.deepStrictEqual(written, ["a\n", "b\n", "c\n"])
    }))

  it.effect("drains both control replies when stdout resumes after EOF", () =>
    Effect.gen(function*() {
      const { close, ended, entered, eof, feed, peer, release, written } = yield* gated
      const serving = yield* peer.serve(Method.router([])).pipe(Effect.ensuring(close), Effect.forkChild)
      yield* feed("{")
      yield* entered
      yield* feed("[]")
      yield* eof
      yield* ended
      yield* TestClock.adjust("500 millis")
      yield* release
      yield* Fiber.join(serving)
      const reply = Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.Int }) }))
      const decode = Schema.decodeEffect(reply)
      const replies = yield* Effect.forEach(written, (line) => decode(line))
      assert.deepStrictEqual(Arr.map(replies, (r) => r.error.code), [-32700, -32600])
    }))

  it.effect("finishes queued notifications in order when a handler resumes after EOF", () =>
    Effect.gen(function*() {
      const { close, ended, eof, feed, peer } = yield* gated
      const started = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const completed: Array<number> = []
      const router = Method.router([
        Method.handleNotification(Note, ({ n }) => Effect.gen(function*() {
          if (n === 1) {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(resume)
          }
          completed.push(n)
        }))
      ])
      const serving = yield* peer.serve(router).pipe(Effect.ensuring(close), Effect.forkChild)
      yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":1}}")
      yield* Deferred.await(started)
      yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":2}}")
      yield* eof
      yield* ended
      yield* TestClock.adjust("500 millis")
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(serving)
      assert.deepStrictEqual(completed, [1, 2])
    }))

  for (const stop of ["deadline", "stdin failure", "stdout failure", "interruption", "overflow"]) {
    it.effect(`interrupts blocked workers and abandons queued jobs on ${stop}`, () =>
      Effect.gen(function*() {
        const { close, ended, entered, eof, failInput, feed, gate, peer, release, written } = yield* gated
        const interrupted = yield* Deferred.make<void>()
        const started: Array<number> = []
        const block = Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
        const serving = yield* Effect.forkChild(peer.serve(Method.router([
          Method.handleNotification(Note, ({ n }) => Effect.suspend(() => {
            started.push(n)
            return n === 1 ? block : Effect.void
          }))
        ])))
        yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":1}}")
        yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":2}}")
        // The reader has admitted both notifications by the time the sink sees this reply.
        yield* feed("[]")
        yield* entered
        yield* feed("{")
        if (stop === "deadline") {
          yield* eof
          yield* ended
          yield* TestClock.adjust("999 millis")
          assert.isFalse(yield* Deferred.isDone(interrupted))
          yield* TestClock.adjust(1)
        } else if (stop === "stdin failure") yield* failInput
        else if (stop === "stdout failure") yield* Deferred.die(gate, "broken stdout")
        else if (stop === "interruption") yield* Fiber.interrupt(serving)
        else yield* feed(Str.repeat("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":3}}\n", 64))
        const exit = yield* Fiber.await(serving)
        assert.isTrue(stop === "interruption" ? Exit.hasInterrupts(exit) : Exit.isSuccess(exit))
        assert.isTrue(yield* Deferred.isDone(interrupted))
        yield* release
        yield* close
        assert.deepStrictEqual(started, [1])
        assert.strictEqual(written.length, stop === "interruption" || stop === "overflow" ? 1 : 0)
      }))
  }

  it.effect("interrupts a stalled writer immediately on abort", () =>
    Effect.gen(function*() {
      const { abort, entered, send, written } = yield* gated
      const first = yield* send("first")
      yield* entered
      const queued = yield* send("queued")
      yield* abort
      for (const fiber of [first, queued]) assert.isTrue(Exit.hasFails(yield* Fiber.await(fiber)))
      assert.deepStrictEqual(written, [])
    }))

  it.effect("limits the time spent draining a stalled writer on a clean close", () =>
    Effect.gen(function*() {
      const { close, entered, send } = yield* gated
      const first = yield* send("first")
      yield* entered
      const closing = yield* close.pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(closing)
      assert.isTrue(Exit.hasFails(yield* Fiber.await(first)))
    }))

  it.effect("starts the drain deadline at EOF even when masked cleanup still needs stdout", () =>
    Effect.gen(function*() {
      const { entered, eof, peer } = yield* gated
      const serving = yield* Effect.forkChild(peer.serve(Method.router([])))
      const cleanup = yield* peer.notify(Note, { n: 1 }).pipe(Effect.uninterruptible, Effect.forkChild)
      yield* entered
      yield* eof
      yield* Fiber.join(serving)
      assert.isUndefined(cleanup.pollUnsafe())
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(cleanup)
    }))

  it.effect("drops error replies to a burst of unparseable input past a full outbox and keeps serving", () =>
    Effect.gen(function*() {
      const { close, entered, eof, feed, peer, release, send, written } = yield* gated
      const answered = yield* Deferred.make<void>()
      const serving = yield* Effect.forkChild(peer.serve(Method.router([
        Method.handle(
          Ask,
          () => afterResponse(Deferred.succeed(answered, undefined).pipe(Effect.asVoid)).pipe(Effect.as("up"))
        )
      ])))
      yield* send("first")
      yield* entered
      yield* feed(Str.repeat("{\n", 50) + Str.repeat("[]\n", 50))
      yield* feed("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ask\"}")
      yield* release
      const outcome = yield* Effect.raceFirst(
        Deferred.await(answered).pipe(Effect.as("answered")),
        Fiber.await(serving).pipe(Effect.as("ended"))
      )
      assert.strictEqual(outcome, "answered")
      yield* eof
      yield* Fiber.join(serving)
      yield* close
      const reply = Schema.fromJsonString(Schema.Struct({
        id: Schema.NullOr(Schema.Int),
        result: Schema.optionalKey(Schema.String),
        error: Schema.optionalKey(Schema.Struct({ code: Schema.Int }))
      }))
      const replies = yield* Effect.forEach(Arr.drop(written, 1), (line) => Schema.decodeEffect(reply)(line))
      assert.isTrue(Arr.some(replies, (r) => r.id === 1 && r.result === "up"))
      const errors = Arr.filter(replies, (r) => r.error !== undefined)
      assert.isAtLeast(errors.length, 64)
      assert.isBelow(errors.length, 100)
    }))

  it.effect("fails in-flight, buffered, blocked and later sends when stdout fails", () =>
    Effect.gen(function*() {
      const { entered, fill, gate, peer, send, transport } = yield* gated
      const serving = yield* Effect.forkScoped(peer.serve(Method.router([])))
      const first = yield* send("first")
      yield* entered
      const queued = yield* fill
      const blocked = yield* send("blocked")
      const last = yield* send("last")
      yield* Deferred.die(gate, "closed pipe")
      yield* Fiber.join(serving)
      for (const fiber of [first, ...queued, blocked, last]) assert.isTrue(Exit.hasFails(yield* Fiber.await(fiber)))
      assert.isTrue(Exit.hasFails(yield* Effect.exit(transport.send("late"))))
    }))

  it.effect("does not wait for output capacity to interrupt or time out a request", () =>
    Effect.gen(function*() {
      const { entered, fill, peer, send } = yield* gated
      yield* send("first")
      yield* entered
      yield* fill
      const interrupted = yield* peer.request(Ask, undefined).pipe(Effect.forkChild({ startImmediately: true }))
      const timed = yield* peer.request(Ask, undefined, { timeout: "1 second" }).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.forkChild(Fiber.interrupt(interrupted), { startImmediately: true })
      yield* TestClock.adjust("1 second")
      assert.isDefined(interrupted.pollUnsafe())
      assert.isDefined(timed.pollUnsafe())
      assert.include((yield* Fiber.join(timed)).message, "timed out")
    }))

  it.effect("closes a request still waiting for stdout on stdin EOF", () =>
    Effect.gen(function*() {
      const { entered, eof, fill, peer, send } = yield* gated
      const serving = yield* Effect.forkScoped(peer.serve(Method.router([])))
      yield* send("first")
      yield* entered
      yield* fill
      const request = yield* peer.request(Ask, undefined).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true })
      )
      yield* eof
      yield* Fiber.join(serving)
      yield* TestClock.adjust(0)
      assert.isDefined(request.pollUnsafe())
      assert.strictEqual((yield* Fiber.join(request)).message, "Connection closed")
    }))

  it.effect("reads responses and cancellations past malformed input and ordered notifications with a full outbox", () =>
    Effect.gen(function*() {
      const { entered, feed, fill, peer, release } = yield* gated
      const running = yield* Deferred.make<void>()
      const cancelled = yield* Deferred.make<void>()
      const notes: Array<number> = []
      const started = yield* Deferred.make<void>()
      const finished = yield* Deferred.make<void>()
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Slow, () =>
          Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined))
          )),
        Method.handleNotification(Note, ({ n }) => Effect.gen(function*() {
          notes.push(n)
          yield* Deferred.succeed(started, undefined)
          if (n === 1) yield* peer.notify(Note, { n })
          else yield* Deferred.succeed(finished, undefined)
        }))
      ])))
      const request = yield* peer.request(Ask, undefined).pipe(Effect.forkChild)
      yield* entered
      yield* fill
      yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"slow\",\"id\":7,\"params\":{}}")
      yield* Deferred.await(running)
      yield* feed("{\n[]\n{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":1}}")
      yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"note\",\"params\":{\"n\":2}}")
      yield* feed("{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":\"ok\"}")
      yield* feed("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancel_request\",\"params\":{\"requestId\":7}}")
      yield* TestClock.adjust(0)
      yield* Deferred.await(cancelled)
      yield* Deferred.await(started)
      assert.deepStrictEqual(notes, [1])
      assert.strictEqual(yield* Fiber.join(request), "ok")
      yield* release
      yield* Deferred.await(finished)
      assert.deepStrictEqual(notes, [1, 2])
    }))
})
