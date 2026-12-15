import { NodePath, NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Option, Path, pipe, PubSub, Queue, Schema, Stream, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { pathToFileURL } from "node:url"
import * as Bridge from "../src/mcp/Bridge.ts"
import type { McpServerConfig } from "../src/mcp/Config.ts"
import { connect } from "../src/mcp/McpClient.ts"
import { startHttpServer } from "./helpers/McpHttpServer.ts"

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const { fixture, root } = Effect.runSync(
  Effect.gen(function*() {
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))
    return { fixture: file, root: path.dirname(file) }
  }).pipe(Effect.provide(NodePath.layer))
)

const stdioServer: McpServerConfig = {
  _tag: "Stdio",
  name: "fixture",
  command: process.execPath,
  args: [fixture],
  env: {}
}

const options = { roots: [root], clientInfo: { name: "lacp-test", version: "0.0.0" } }

const TestLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)

describe("McpClient over stdio", () => {
  it.live("escapes delimiters in file URLs for MCP roots", () =>
    Effect.gen(function*() {
      const name = "a #?%.txt"
      const extra = (yield* Path.Path).join(root, name)
      const mcp = yield* connect(stdioServer, { ...options, roots: [root, extra] })
      const reply = yield* mcp.callTool("roots", {}, "10 seconds")
      assert.deepStrictEqual(reply.content, [{
        type: "text",
        text: yield* encodeJson([
          { uri: pathToFileURL(root).href, name: "fixtures" },
          { uri: pathToFileURL(extra).href, name }
        ])
      }])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("initializes, pages through tools, calls them and follows list_changed", () =>
    Effect.gen(function*() {
      const mcp = yield* connect(stdioServer, options)
      assert.strictEqual(mcp.info.serverInfo.name, "fixture")
      assert.deepStrictEqual(Arr.map(yield* mcp.tools, (t) => t.name), ["echo", "add", "reveal", "roots"])

      const echo = yield* mcp.callTool("echo", { text: "hi" }, "10 seconds")
      assert.deepStrictEqual(echo.content, [{ type: "text", text: "hi" }])

      // The server asked for roots after `initialized`; it reports what it got.
      const roots = yield* mcp.callTool("roots", {}, "10 seconds")
      assert.deepStrictEqual(roots.content, [{
        type: "text",
        text: yield* encodeJson([{ uri: pathToFileURL(root).href, name: "fixtures" }])
      }])

      const changes = yield* mcp.changes
      yield* mcp.callTool("reveal", {}, "10 seconds")
      const updated = yield* PubSub.take(changes)
      assert.include(Arr.map(updated, (t) => t.name), "secret")
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))
})

describe("Bridge", () => {
  it("names tools for Letta: namespaced, sanitized, at most 64 characters", () => {
    assert.strictEqual(Bridge.lettaToolName("t3-code", "read_file"), "mcp__t3-code__read_file")
    assert.strictEqual(Bridge.lettaToolName("my server", "do.it!"), "mcp__my_server__do_it_")
    const long = Bridge.lettaToolName(Str.repeat("a", 40), Str.repeat("b", 40))
    assert.strictEqual(long.length, 64)
    assert.notStrictEqual(long, Bridge.lettaToolName(Str.repeat("a", 40), Str.repeat("c", 40)))
  })

  it.live("routes three colliding names to their original tools across a reordered refresh", () =>
    Effect.gen(function*() {
      const bridge = yield* Bridge.connectAll([{ ...stdioServer, args: [fixture, "--collisions"] }], options)
      const originalNames = new Map<string, string>()
      const check = Effect.gen(function*() {
        const tools = yield* bridge.tools
        for (const original of ["a.b", "a_b", "a b"]) {
          const tool = Option.getOrThrow(Arr.findFirst(tools, (t) => t.label === `fixture: ${original}`))
          assert.isAtMost(tool.name.length, 64)
          assert.strictEqual(tool.name, originalNames.get(original) ?? tool.name)
          originalNames.set(original, tool.name)
          assert.deepStrictEqual(yield* bridge.call(tool.name, {}), { content: [{ type: "text", text: original }] })
        }
      })
      yield* check
      const changes = yield* bridge.changes.pipe(Stream.toQueue({ capacity: 1 }))
      yield* bridge.call("mcp__fixture__reveal", {})
      yield* Queue.take(changes).pipe(Effect.orDie, Effect.timeout("5 seconds"))
      yield* check
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.effect("converts MCP results to Letta results", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        yield* Bridge.toLettaResult({
          content: [
            { type: "text", text: "a" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "resource", resource: { uri: "file:///x", text: "body" } },
            { type: "resource_link", uri: "file:///y", name: "y" }
          ],
          isError: true
        }),
        {
          content: [
            { type: "text", text: "a" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "text", text: "body" },
            { type: "text", text: "y: file:///y" }
          ],
          is_error: true
        }
      )
      assert.deepStrictEqual(yield* Bridge.toLettaResult({ content: [], structuredContent: { sum: 3 } }), {
        content: [{ type: "text", text: "{\"sum\":3}" }]
      })
    }))

  it.live("bridges reachable servers and reports the others", () =>
    Effect.gen(function*() {
      const bridge = yield* Bridge.connectAll([
        stdioServer,
        { _tag: "Stdio", name: "broken", command: "/nonexistent/mcp-server", args: [], env: {} }
      ], options)
      assert.deepStrictEqual(bridge.connected, ["fixture"])
      assert.strictEqual(bridge.failures.length, 1)
      assert.strictEqual(bridge.failures[0]?.server, "broken")

      const tools = yield* bridge.tools
      const echo = pipe(tools, Arr.findFirst((t) => t.name === "mcp__fixture__echo"), Option.getOrUndefined)
      assert.deepStrictEqual(echo, {
        name: "mcp__fixture__echo",
        label: "fixture: Echo",
        description: "Echo text back (MCP tool `echo` from the editor's `fixture` server)",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        timeout_ms: 300_000,
        auto_background: false
      })
      assert.deepStrictEqual(Option.getOrUndefined(bridge.describe("mcp__fixture__echo")), {
        title: "fixture: Echo",
        kind: "read"
      })
      assert.deepStrictEqual(Option.getOrUndefined(bridge.describe("mcp__fixture__add")), {
        title: "fixture: add",
        kind: "other"
      })

      assert.deepStrictEqual(yield* bridge.call("mcp__fixture__echo", { text: "yo" }), {
        content: [{ type: "text", text: "yo" }]
      })
      assert.deepStrictEqual(yield* bridge.call("mcp__fixture__add", { a: 1, b: 2 }), {
        content: [{ type: "text", text: "{\"sum\":3}" }]
      })
      const unknown = yield* bridge.call("mcp__nope__x", {})
      assert.strictEqual(unknown.is_error, true)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))
})

describe("McpClient over Streamable HTTP", () => {
  it.live("speaks JSON and SSE replies and keeps the session id", () =>
    Effect.gen(function*() {
      const { sessions, url, versions } = yield* startHttpServer
      const mcp = yield* connect({ _tag: "Http", name: "web", url, headers: { authorization: "Bearer t" } }, options)
      assert.strictEqual(mcp.info.protocolVersion, "2025-06-18")
      assert.deepStrictEqual(Arr.map(yield* mcp.tools, (t) => t.name), ["search"])
      const result = yield* mcp.callTool("search", { q: "effect" }, "10 seconds")
      assert.deepStrictEqual(result.content, [{ type: "text", text: "found effect" }])
      // A reply may carry both members, with null for the one that does not apply.
      assert.deepStrictEqual((yield* mcp.callTool("both", {}, "10 seconds")).content, [])
      assert.strictEqual(sessions[0], undefined)
      assert.isTrue(Arr.every(sessions.slice(1), (s) => s === "session-123"))
      // The negotiated version is sent on every request after initialization.
      assert.deepStrictEqual(versions.slice(-2), ["2025-06-18", "2025-06-18"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("accepts only the matching unambiguous reply on a POST stream", () =>
    Effect.gen(function*() {
      const { held, url } = yield* startHttpServer
      const mcp = yield* connect({ _tag: "Http", name: "web", url, headers: {} }, options)
      const other = yield* Effect.forkScoped(mcp.callTool("hold", {}, "30 seconds"))
      yield* held
      const result = yield* mcp.callTool("mixed", {}, "10 seconds")
      assert.deepStrictEqual(result.content, [{ type: "text", text: "correct" }])
      assert.isUndefined(other.pollUnsafe())
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("interrupts an outstanding POST while the session stays usable", () =>
    Effect.gen(function*() {
      const { aborted, held, url } = yield* startHttpServer
      const mcp = yield* connect({ _tag: "Http", name: "web", url, headers: {} }, options)
      yield* Effect.scoped(Effect.gen(function*() {
        yield* Effect.forkScoped(mcp.callTool("hold", {}, "30 seconds"))
        yield* held
      }))
      yield* aborted.pipe(Effect.timeout("2 seconds"))
      assert.strictEqual((yield* mcp.tools).length, 1)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("fails empty or truncated responses promptly without echoing secrets", () =>
    Effect.gen(function*() {
      const { url } = yield* startHttpServer
      const mcp = yield* connect({ _tag: "Http", name: "web", url: url + "?key=private-url", headers: {} }, options)
      for (const name of ["empty", "early", "bad"]) {
        const error = yield* mcp.callTool(name, {}, "30 seconds").pipe(Effect.flip, Effect.timeout("2 seconds"))
        assert.notInclude(error.message, "private-")
        assert.notInclude(error.message, "timed out")
      }
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("turns HTTP failures into request errors", () =>
    Effect.gen(function*() {
      const error = yield* connect(
        { _tag: "Http", name: "down", url: "http://127.0.0.1:9/mcp", headers: {} },
        { ...options, timeout: "5 seconds" }
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "McpError")
      assert.include(error.message, "initialize failed")
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))
})
