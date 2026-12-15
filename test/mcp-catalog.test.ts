import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  ConfigProvider,
  Deferred,
  Effect,
  Layer,
  Logger,
  Option,
  Path,
  PubSub,
  Queue,
  References,
  Schema,
  Stream,
  String as Str
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import * as Bridge from "../src/mcp/Bridge.ts"
import { connect } from "../src/mcp/McpClient.ts"
import * as Mcp from "../src/mcp/Protocol.ts"

const options = { roots: [], clientInfo: { name: "test", version: "1" } }
const server = (host: string) => ({ _tag: "Http", name: "editor", url: `https://${host}/`, headers: {} } as const)
const tools = (...names: Array<string>) => Arr.map(names, (name) => ({ name, inputSchema: { type: "object" } }))
const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({
  method: Schema.String,
  id: Schema.optionalKey(Schema.Int),
  params: Schema.Struct({ name: Schema.optionalKey(Schema.String), cursor: Schema.optionalKey(Schema.String) })
})))
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/** A signal tool sends a list change before replying. Other calls report where they were routed. */
const catalogClient = (
  list: (host: string, cursor?: string) => Effect.Effect<typeof Mcp.ListToolsResult.Type, string>,
  notifyBefore?: "initialize" | "tools/list"
) => {
  let pending = notifyBefore
  return HttpClient.make((request, url) =>
    Effect.gen(function*() {
      const reply = (response: Response) => HttpClientResponse.fromWeb(request, response)
      if (request.body._tag !== "Uint8Array") return reply(new Response(null, { status: 405 }))
      const { id, method, params } = yield* decode(new TextDecoder().decode(request.body.body))
      if (id === undefined) return reply(new Response(null, { status: 202 }))
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result })
      const changed = { jsonrpc: "2.0", method: Mcp.ToolsListChanged.name, params: {} }
      const host = url.hostname
      const response = method === "initialize"
        ? ok({
          protocolVersion: Mcp.LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: host }
        })
        : method === "tools/list"
        ? yield* list(host, params.cursor).pipe(Effect.match({
          onSuccess: ok,
          onFailure: (message) => ({ jsonrpc: "2.0", id, error: { code: -32603, message } })
        }))
        : ok({ content: [{ type: "text", text: `${host}/${params.name}` }] })
      const notify = pending === method || Str.startsWith(params.name ?? "", "signal")
      if (pending === method) pending = undefined
      const body = yield* encode(response)
      if (notify) {
        const log = params.name === "signalLog"
          ? `data: ${yield* encode({
            jsonrpc: "2.0",
            method: Mcp.LogMessage.name,
            params: { level: "info", data: "server-canary" }
          })}\n\n`
          : ""
        const events = `${log}data: ${yield* encode(changed)}\n\ndata: ${body}\n\n`
        return reply(new Response(events, { headers: { "content-type": "text/event-stream" } }))
      }
      return reply(new Response(body, { headers: { "content-type": "application/json" } }))
    }).pipe(Effect.orDie)
  )
}

/** Two connections share a label. Each server can change its catalog independently. */
const editors = Effect.fnUntraced(function*(initial: ReadonlyArray<string>) {
  const catalogs = new Map<string, ReadonlyArray<string>>([["a.test", initial]])
  const signal = (host: string) => host === "a.test" ? "signalA" : "signalB"
  let revision = 0
  const client = catalogClient((host) => Effect.succeed({
    // Changing the description guarantees a notification even for a repeated generated catalog.
    tools: [
      { name: signal(host), description: String(revision), inputSchema: {} },
      ...tools(...(catalogs.get(host) ?? []))
    ]
  }))
  const bridge = yield* Bridge.connectAll([server("a.test"), server("b.test")], options).pipe(
    Effect.provideService(HttpClient.HttpClient, client)
  )
  const changes = yield* bridge.changes.pipe(Stream.toQueue({ capacity: 1 }))
  const update = Effect.fnUntraced(function*(host: string, names: ReadonlyArray<string>) {
    catalogs.set(host, names)
    revision++
    yield* bridge.call(Bridge.lettaToolName("editor", signal(host)), {})
    yield* Queue.take(changes).pipe(Effect.orDie)
  })
  return { bridge, update }
})

describe("MCP catalogs", () => {
  it.effect("keeps MCP notification data and tool arguments out of logs unless wire capture is enabled", () =>
    Effect.gen(function*() {
      for (const capture of [false, true]) {
        const lines: Array<string> = []
        let revision = 0
        const client = catalogClient(() => Effect.succeed({ tools: tools(String(revision++)) }))
        yield* Effect.gen(function*() {
          const mcp = yield* connect(server("a.test"), options)
          const updates = yield* mcp.changes
          yield* mcp.callTool("signalLog", { text: "client-canary" }, "5 seconds")
          // The FIFO worker handles the log notification before the catalog invalidation.
          yield* PubSub.take(updates)
        }).pipe(
          Effect.scoped,
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ LACP_CAPTURE_WIRE: String(capture) }))),
          Effect.provideService(References.MinimumLogLevel, "Trace"),
          Effect.provide(Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))]))
        )
        const log = Arr.join(lines, "\n")
        assert.include(log, "[mcp:editor] notifications/message")
        assert.strictEqual(Str.includes(log, "server-canary"), capture)
        assert.strictEqual(Str.includes(log, "client-canary"), capture)
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("never redirects an old name to a different connection with the same label", () =>
    Effect.gen(function*() {
      const { bridge, update } = yield* editors(["delete"])
      const original = "mcp__editor__delete"
      const first = yield* bridge.call(original, {})
      assert.deepStrictEqual(first.content, [{ type: "text", text: "a.test/delete" }])
      yield* update("a.test", [])
      yield* update("b.test", ["delete"])
      assert.strictEqual((yield* bridge.call(original, {})).is_error, true)
      const replacement = Option.getOrThrow(
        Arr.findFirst(yield* bridge.tools, (tool) => tool.label === "editor: delete")
      )
      assert.deepStrictEqual((yield* bridge.call(replacement.name, {})).content, [{
        type: "text",
        text: "b.test/delete"
      }])
      yield* update("a.test", ["delete"])
      assert.deepStrictEqual(yield* bridge.call(original, {}), first)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("preserves established owners on suffix and hash collisions and skips exact duplicates", () =>
    Effect.gen(function*() {
      // In slot zero, a.b hashes to 01hvlwiy, and both punctuation strings hash to 01c90dnm.
      const { bridge, update } = yield* editors(["a_b", "a_b_01hvlwiy", "op_______", "op&!:+.@."])
      const before = yield* bridge.tools
      yield* update("a.test", ["a_b", "a_b_01hvlwiy", "a.b", "op_______", "op&!:+.@.", "op??:!#++", "dup", "dup"])
      assert.deepStrictEqual(Arr.map(yield* bridge.tools, (t) => t.name), Arr.map(before, (t) => t.name))
      assert.deepStrictEqual((yield* bridge.call("mcp__editor__a_b_01hvlwiy", {})).content, [{
        type: "text",
        text: "a.test/a_b_01hvlwiy"
      }])
      assert.deepStrictEqual((yield* bridge.call("mcp__editor__op________01c90dnm", {})).content, [{
        type: "text",
        text: "a.test/op&!:+.@."
      }])
    }).pipe(Effect.provide(NodeServices.layer)))

  const long = Str.repeat("a", 70)
  const change = Schema.Struct({
    host: Schema.Literals(["a.test", "b.test"]),
    names: Schema.Array(Schema.Literals(["a.b", "a_b", "a b", `${long}.`, `${long}_`])).check(Schema.isMaxLength(4))
  })

  it.effect.prop("successful calls always keep their original connection and tool", [
    Schema.Array(change).check(Schema.isBetweenLength(2, 5))
  ], ([history]) =>
    Effect.gen(function*() {
      const { bridge, update } = yield* editors(["a.b"])
      const owners = new Map<string, string>()
      const check = Effect.gen(function*() {
        for (const { name } of yield* bridge.tools) {
          if (Str.startsWith(name, "mcp__editor__signal")) continue
          assert.isAtMost(name.length, 64)
          const { content, is_error } = yield* bridge.call(name, {})
          assert.isNotTrue(is_error)
          const destination = content[0]
          assert(destination?.type === "text" && destination.text !== undefined)
          assert.strictEqual(destination.text, owners.get(name) ?? destination.text)
          owners.set(name, destination.text)
        }
      })
      yield* check
      for (const { host, names } of history) {
        yield* update(host, names)
        yield* check
      }
    }).pipe(Effect.provide(NodeServices.layer)), { arbitrary: { runs: 25 }, timeout: 20000 })

  it.effect("retries the last invalidation from page one after a failed second page", () =>
    Effect.gen(function*() {
      const failed = yield* Deferred.make<void>()
      let attempts = 0
      const client = catalogClient((_, cursor) => Effect.gen(function*() {
        if (cursor === undefined) {
          attempts++
          if (attempts === 1) return { tools: tools("old") }
          return { tools: tools("first"), nextCursor: "next" }
        }
        if (attempts === 2) {
          yield* Deferred.succeed(failed, undefined)
          return yield* Effect.fail("transient")
        }
        return { tools: tools("second") }
      }))
      const mcp = yield* connect(server("a.test"), options).pipe(Effect.provideService(HttpClient.HttpClient, client))
      const updates = yield* mcp.changes
      yield* mcp.callTool("signal", {}, "5 seconds")
      yield* Deferred.await(failed)
      assert.deepStrictEqual(yield* mcp.tools, tools("old"))
      yield* TestClock.adjust("5 seconds")
      assert.strictEqual(attempts, 3)
      assert.deepStrictEqual(yield* PubSub.take(updates), tools("first", "second"))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect.each([50, 51])(
    "publishes a %i-page catalog only if complete within the limit",
    (total) =>
      Effect.gen(function*() {
        let pages = 0
        const client = catalogClient(() => {
          pages++
          return Effect.succeed({
            tools: tools(String(pages)),
            ...(pages < total ? { nextCursor: String(pages) } : {})
          })
        })
        const result = yield* connect(server("a.test"), options).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.result
        )
        assert.strictEqual(pages, 50)
        if (total === 50) {
          assert(result._tag === "Success")
          assert.lengthOf(yield* result.success.tools, 50)
        } else {
          assert(result._tag === "Failure")
          assert.include(result.failure.message, "50 pages")
        }
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect.each(["initialize", "tools/list"] as const)(
    "remembers a change before the first %s reply",
    (notify) =>
      Effect.gen(function*() {
        const resume = yield* Deferred.make<void>()
        let calls = 0
        const client = catalogClient(() =>
          ++calls === 1
            ? Effect.succeed({ tools: tools("initial") })
            : Deferred.await(resume).pipe(Effect.as({ tools: tools("updated") })), notify)
        const mcp = yield* connect(server("a.test"), options).pipe(Effect.provideService(HttpClient.HttpClient, client))
        const changes = yield* mcp.changes
        assert.deepStrictEqual(yield* mcp.tools, tools("initial"))
        yield* Deferred.succeed(resume, undefined)
        assert.deepStrictEqual(yield* PubSub.take(changes), tools("updated"))
        assert.strictEqual(calls, 2)
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("interrupts an outstanding initial listing when its scope closes", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const client = catalogClient(() =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
        )
      )
      yield* Effect.gen(function*() {
        yield* connect(server("a.test"), options).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.forkScoped
        )
        yield* Deferred.await(entered)
      }).pipe(Effect.scoped)
      assert.isTrue(yield* Deferred.isDone(stopped))
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("coalesces notifications during a blocked refresh into one subsequent listing", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let calls = 0
      const client = catalogClient(() => Effect.gen(function*() {
        const call = ++calls
        if (call === 2) {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(resume)
        }
        return { tools: tools(String(call)) }
      }))
      const mcp = yield* connect(server("a.test"), options).pipe(Effect.provideService(HttpClient.HttpClient, client))
      const changes = yield* mcp.changes
      const signal = mcp.callTool("signal", {}, "5 seconds")
      yield* signal
      yield* Deferred.await(entered)
      yield* Effect.repeat(signal, { times: 4 })
      assert.strictEqual(calls, 2)
      yield* Deferred.succeed(resume, undefined)
      assert.deepStrictEqual(yield* PubSub.take(changes), tools("2"))
      assert.deepStrictEqual(yield* PubSub.take(changes), tools("3"))
      yield* TestClock.adjust("1 second")
      assert.strictEqual(calls, 3)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("caps retry delays and stops retrying when its scope closes", () =>
    Effect.gen(function*() {
      let calls = 0
      const entered = yield* Deferred.make<void>()
      const client = catalogClient(() =>
        ++calls === 1
          ? Effect.succeed({ tools: tools("initial") })
          : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      )
      yield* Effect.gen(function*() {
        const mcp = yield* connect(server("a.test"), options).pipe(Effect.provideService(HttpClient.HttpClient, client))
        yield* mcp.callTool("signal", {}, "5 seconds")
        yield* Deferred.await(entered)
        // Seven 30-second request timeouts plus delays of 1, 2, 4, 8, 16, 30 and 30 seconds.
        yield* TestClock.adjust("300 seconds")
        assert.strictEqual(calls, 8)
        yield* TestClock.adjust("1 second")
        assert.strictEqual(calls, 9)
        assert.deepStrictEqual(yield* mcp.tools, tools("initial"))
      }).pipe(Effect.scoped)
      yield* TestClock.adjust("2 minutes")
      assert.strictEqual(calls, 9)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("stops listing once the server's connection closes", () => {
    const lines: Array<string> = []
    return Effect.gen(function*() {
      const path = yield* Path.Path
      const fixture = yield* path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))
      const args = [fixture, "--exit-after-reveal"]
      const mcp = yield* connect({ _tag: "Stdio", name: "dying", command: process.execPath, args, env: {} }, options)
      // The server announces a change and exits before it can be listed.
      yield* mcp.callTool("reveal", {}, "5 seconds")
      const closed = yield* Effect.flip(mcp.callTool("echo", { text: "after exit" }, "5 seconds"))
      assert.strictEqual(closed.message, "Connection closed")
      yield* TestClock.adjust("10 minutes")
      assert.isAtMost(Arr.filter(lines, (line) => Str.includes(line, "tools/list failed")).length, 1)
    }).pipe(Effect.provide(Layer.mergeAll(
      NodeServices.layer,
      FetchHttpClient.layer,
      Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))])
    )))
  })
})
