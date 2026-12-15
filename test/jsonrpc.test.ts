import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  type Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Queue,
  Schema,
  Sink,
  Stdio,
  Stream,
  String as Str
} from "effect"
import { RpcError } from "../src/jsonrpc/JsonRpc.ts"
import * as Method from "../src/jsonrpc/Method.ts"
import { afterResponse, JsonRpcPeer } from "../src/jsonrpc/Peer.ts"
import { Transport } from "../src/jsonrpc/Transport.ts"

const Echo = Method.request("echo", Schema.Struct({ text: Schema.String }), Schema.Struct({ text: Schema.String }))
const Slow = Method.request("slow", Schema.Struct({}), Schema.Struct({}))
const Ask = Method.request("client/ask", Schema.Struct({ q: Schema.String }), Schema.Struct({ a: Schema.String }))
const Note = Method.notification("note", Schema.Struct({ n: Schema.Int }))

const Json = Schema.fromJsonString(Schema.Unknown)

/** A peer under test plus raw access to its wire. */
const harness = Effect.gen(function*() {
  const input = yield* Queue.unbounded<string, Cause.Done>()
  const output = yield* Queue.unbounded<string>()
  const context = yield* Layer.build(
    JsonRpcPeer.layer.pipe(Layer.provide(Transport.layerQueues({ input, output })))
  )
  const peer = Context.get(context, JsonRpcPeer)
  const send = (message: unknown) =>
    Schema.encodeEffect(Json)(message).pipe(Effect.orDie, Effect.flatMap((line) => Queue.offer(input, line)))
  const receive = Queue.take(output).pipe(
    Effect.flatMap((line) => Schema.decodeEffect(Json)(line)),
    Effect.orDie,
    Effect.map((m) => m as any)
  )
  return { peer, send, receive, input }
})

describe("JsonRpcPeer", () => {
  it.live("orders follow-up notifications after individual and batched replies", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Echo, (params) => afterResponse(peer.notify(Note, { n: 1 })).pipe(Effect.as(params)))
      ])))
      const request = { jsonrpc: "2.0", id: 1, method: "echo", params: { text: "hello" } }
      yield* send(request)
      assert.strictEqual((yield* receive).id, 1)
      assert.strictEqual((yield* receive).method, "note")
      yield* send([request, { ...request, id: 2 }])
      assert.strictEqual((yield* receive).length, 2)
      assert.strictEqual((yield* receive).method, "note")
      assert.strictEqual((yield* receive).method, "note")
    }))

  it.live("answers requests and reports standard errors", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      const notes: Array<number> = []
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Echo, ({ text }) => Effect.succeed({ text: Str.toUpperCase(text) })),
        Method.handleNotification(Note, ({ n }) => Effect.sync(() => void notes.push(n)))
      ])))

      yield* send({ jsonrpc: "2.0", id: 1, method: "echo", params: { text: "hi" } })
      assert.deepStrictEqual(yield* receive, { jsonrpc: "2.0", id: 1, result: { text: "HI" } })

      yield* send({ jsonrpc: "2.0", id: "x", method: "nope" })
      const notFound = yield* receive
      assert.strictEqual(notFound.id, "x")
      assert.strictEqual(notFound.error.code, -32601)

      yield* send({ jsonrpc: "2.0", id: 2, method: "echo", params: { text: 42 } })
      assert.strictEqual((yield* receive).error.code, -32602)

      yield* send({ jsonrpc: "2.0", id: 3 })
      const invalid = yield* receive
      assert.strictEqual(invalid.error.code, -32600)
      assert.strictEqual(invalid.id, 3)
      assert.deepStrictEqual(notes, [])
    }))

  it.live("rejects malformed JSON with -32700 and a null id", () =>
    Effect.gen(function*() {
      const { input, peer, receive } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([])))
      yield* Queue.offer(input, "{not json")
      const reply = yield* receive
      assert.strictEqual(reply.id, null)
      assert.strictEqual(reply.error.code, -32700)
    }))

  it.live("rejects an invalid request id without invoking a notification handler", () =>
    Effect.gen(function*() {
      const { peer, send, receive } = yield* harness
      const notes: Array<number> = []
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handleNotification(Note, ({ n }) => Effect.sync(() => void notes.push(n))),
        Method.handle(Echo, Effect.succeed)
      ])))
      yield* send([
        { jsonrpc: "2.0", method: "note", id: true, params: { n: 1 } },
        { jsonrpc: "2.0", method: "note", params: { n: 2 }, extension: true },
        { jsonrpc: "2.0", id: null, method: "echo", params: { text: "ok" } },
        { jsonrpc: "2.0", id: 7, result: {}, error: { code: 1, message: "both" } }
      ])
      const reply = yield* receive
      assert.deepStrictEqual(notes, [2])
      assert.strictEqual(reply[0].error.code, -32600)
      assert.deepStrictEqual(reply[1].result, { text: "ok" })
      assert.strictEqual(reply[2].error.code, -32600)
    }))

  it.live("reserves ids before later cancellations in the same batch and releases them afterward", () =>
    Effect.gen(function*() {
      const { peer, send, receive } = yield* harness
      let calls = 0
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Slow, () => Effect.sync(() => {
          calls++
          return {}
        }))
      ])))
      const request = { jsonrpc: "2.0", id: 1, method: "slow" }
      yield* send([request, request, { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 1 } }])
      const [cancelled, duplicate] = yield* receive
      assert.strictEqual(cancelled.error.code, -32800)
      assert.strictEqual(duplicate.error.code, -32600)
      assert.strictEqual(calls, 0)
      yield* send(request)
      assert.deepStrictEqual((yield* receive).result, {})
      assert.strictEqual(calls, 1)
    }))

  it.live("answers a batch with one array", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Echo, ({ text }) => Effect.succeed({ text }))
      ])))
      yield* send([
        { jsonrpc: "2.0", id: 1, method: "echo", params: { text: "a" } },
        { jsonrpc: "2.0", method: "note", params: { n: 1 } },
        { jsonrpc: "2.0", id: 2, method: "echo", params: { text: "b" } }
      ])
      const reply = yield* receive
      assert.isTrue(Arr.isArray(reply))
      assert.deepStrictEqual(reply.map((r: any) => r.result.text), ["a", "b"])
    }))

  it.live("a later batch request can release every earlier blocked handler", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      const closed = yield* Deferred.make<void>()
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Slow, () => Deferred.await(closed).pipe(Effect.as({}))),
        Method.handle(Echo, (params) => Deferred.succeed(closed, undefined).pipe(Effect.as(params)))
      ])))
      yield* send([
        ...Arr.makeBy(16, (id) => ({ jsonrpc: "2.0", id, method: "slow" })),
        { jsonrpc: "2.0", id: 16, method: "echo", params: { text: "close" } }
      ])
      const batch = yield* receive
      assert.strictEqual(batch.length, 17)
      assert.deepStrictEqual(batch[16].result, { text: "close" })
    }))

  it.live("an interrupted handler cannot abandon queued requests or keep their IDs reserved", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Slow, () => Effect.interrupt),
        Method.handle(Echo, Effect.succeed)
      ])))
      const last = { jsonrpc: "2.0", id: 40, method: "echo", params: { text: "last" } }
      yield* send([
        { jsonrpc: "2.0", id: 0, method: "slow" },
        ...Arr.makeBy(39, (i) => ({ ...last, id: i + 1 })),
        last
      ])
      const batch = yield* receive
      assert.strictEqual(batch.length, 41)
      assert.strictEqual(batch[0].error.code, -32800)
      assert.deepStrictEqual(batch[40].result, last.params)
      yield* send(last)
      assert.deepStrictEqual((yield* receive).result, last.params)
    }))

  it.live("fails a pending request locally on a malformed reply without answering the reply", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([Method.handle(Echo, Effect.succeed)])))
      const ask = yield* peer.request(Ask, { q: "why?" }).pipe(Effect.flip, Effect.forkChild)
      const { id } = yield* receive
      yield* send([
        { jsonrpc: "2.0", id, result: { a: "bad" }, error: { code: 1, message: "both" } },
        { jsonrpc: "2.0", id, method: "echo", params: { text: "separate" } }
      ])
      assert.deepStrictEqual(yield* receive, [{ jsonrpc: "2.0", id, result: { text: "separate" } }])
      assert.strictEqual((yield* Fiber.join(ask)).code, -32603)
      const missing = yield* peer.request(Ask, { q: "missing?" }).pipe(Effect.flip, Effect.forkChild)
      yield* send({ jsonrpc: "2.0", id: (yield* receive).id })
      assert.strictEqual((yield* Fiber.join(missing)).code, -32603)
    }))

  it.live("cancels an in-flight request with $/cancel_request (-32800)", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      const interrupted = yield* Deferred.make<void>()
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Slow, () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))))
      ])))
      yield* send({ jsonrpc: "2.0", id: 7, method: "slow", params: {} })
      yield* Effect.sleep("20 millis")
      yield* send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 7 } })
      const reply = yield* receive
      assert.strictEqual(reply.id, 7)
      assert.strictEqual(reply.error.code, -32800)
      yield* Deferred.await(interrupted)
    }))

  it.live("sends requests to the remote side and decodes the result", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([])))
      const fiber = yield* peer.request(Ask, { q: "why?" }).pipe(Effect.forkChild)
      const outgoing = yield* receive
      assert.strictEqual(outgoing.method, "client/ask")
      assert.deepStrictEqual(outgoing.params, { q: "why?" })
      yield* send({ jsonrpc: "2.0", id: outgoing.id, result: { a: "because" } })
      assert.deepStrictEqual(yield* Fiber.join(fiber), { a: "because" })

      const failing = yield* peer.request(Ask, { q: "no" }).pipe(Effect.flip, Effect.forkChild)
      const second = yield* receive
      yield* send({ jsonrpc: "2.0", id: second.id, error: { code: -32000, message: "auth" } })
      const error = yield* Fiber.join(failing)
      assert.instanceOf(error, RpcError)
      assert.strictEqual(error.code, -32000)

      // Some peers serialize both members, with null for the one that does not apply.
      const both = yield* peer.request(Ask, { q: "both?" }).pipe(Effect.forkChild)
      yield* send({ jsonrpc: "2.0", id: (yield* receive).id, result: { a: "yes" }, error: null })
      assert.deepStrictEqual(yield* Fiber.join(both), { a: "yes" })
      const refused = yield* peer.request(Ask, { q: "both, refused?" }).pipe(Effect.flip, Effect.forkChild)
      yield* send({ jsonrpc: "2.0", id: (yield* receive).id, result: null, error: { code: -32000, message: "auth" } })
      assert.strictEqual((yield* Fiber.join(refused)).code, -32000)
    }))

  it.live("lets a handler call back into the client mid-request", () =>
    Effect.gen(function*() {
      const { peer, receive, send } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([
        Method.handle(Echo, ({ text }) => peer.request(Ask, { q: text }).pipe(Effect.map(({ a }) => ({ text: a }))))
      ])))
      yield* send({ jsonrpc: "2.0", id: 1, method: "echo", params: { text: "ping" } })
      const callback = yield* receive
      assert.strictEqual(callback.method, "client/ask")
      yield* send({ jsonrpc: "2.0", id: callback.id, result: { a: "pong" } })
      assert.deepStrictEqual(yield* receive, { jsonrpc: "2.0", id: 1, result: { text: "pong" } })
    }))

  it.live("sends $/cancel_request when an outgoing request is interrupted", () =>
    Effect.gen(function*() {
      const { peer, receive } = yield* harness
      yield* Effect.forkScoped(peer.serve(Method.router([])))
      const fiber = yield* peer.request(Ask, { q: "wait" }).pipe(Effect.forkChild)
      const outgoing = yield* receive
      yield* Fiber.interrupt(fiber)
      const cancel = yield* receive
      assert.deepStrictEqual(cancel, { jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: outgoing.id } })
    }))

  it.live("a failed stdout closes the peer even when stdin stays open", () =>
    Effect.gen(function*() {
      const stdio = Stdio.layerTest({
        stdin: Stream.never,
        stdout: () => Sink.forEach(() => Effect.die("closed test pipe"))
      })
      const context = yield* Layer.build(
        JsonRpcPeer.layer.pipe(Layer.provide(Transport.layerStdio), Layer.provide(stdio))
      )
      const peer = Context.get(context, JsonRpcPeer)
      const serving = yield* Effect.forkScoped(peer.serve(Method.router([])))
      const failed = yield* peer.request(Ask, { q: "pending" }).pipe(Effect.flip)
      assert.strictEqual(failed.message, "Connection closed")
      yield* Fiber.join(serving)
      const late = yield* peer.request(Ask, { q: "later" }).pipe(Effect.flip)
      assert.strictEqual(late.message, "Connection closed")
    }).pipe(Effect.timeout("2 seconds")))

  it.live("unencodable requests fail before waiting for an answer", () =>
    Effect.gen(function*() {
      const { peer } = yield* harness
      const invalid = Method.request("invalid", Schema.Unknown, Schema.Unknown)
      const error = yield* peer.request(invalid, { value: 1n }).pipe(Effect.flip)
      assert.include(error.message, "encode outgoing")
    }).pipe(Effect.timeout("2 seconds")))

  it.live("fails requests at once after the connection is gone", () =>
    Effect.gen(function*() {
      const { input, peer } = yield* harness
      const serving = yield* Effect.forkScoped(peer.serve(Method.router([])))
      yield* Queue.end(input)
      yield* Fiber.join(serving)
      const error = yield* peer.request(Ask, { q: "anyone?" }).pipe(Effect.timeout("1 second"), Effect.flip)
      assert.strictEqual(error._tag, "RpcError")
      assert.include(error.message, "Connection closed")
    }).pipe(Effect.scoped))
})
