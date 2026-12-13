import { NodePath } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Path, pipe, Ref, Schema } from "effect"
import { initializeHybrid, initializeV1, start } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const RootNames = Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String })))

// stdio servers start in the session's cwd, so it has to exist.
const { cwd, fixture } = Effect.runSync(
  Effect.gen(function*() {
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))
    return { fixture: file, cwd: path.dirname(file) }
  }).pipe(Effect.provide(NodePath.layer))
)

const v2Server = { type: "stdio", name: "fixture", command: process.execPath, args: [fixture], env: [] }
const v1Server = { name: "fixture", command: process.execPath, args: [fixture], env: [] }

const toolNames = (command: any): ReadonlyArray<string> =>
  command.external_tools.flatMap((group: any) => group.tools.map((tool: any) => tool.name))

const callRequest = (sessionId: string, id: string, tool: string, input: Record<string, unknown>) => ({
  type: "external_tool_call_request",
  request_id: id,
  runtime: Fake.runtime(sessionId),
  tool_call_id: `call-${id}`,
  tool_name: tool,
  input
})

const isResponse = (id: string) => (c: any) => c.type === "external_tool_call_response" && c.request_id === id

/** Sends the session's first prompt (which starts its conversation) and returns the conversation. */
const firstPrompt = (client: Effect.Success<ReturnType<typeof start>>, fake: Fake.FakeLetta, sessionId: string) =>
  Effect.gen(function*() {
    yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "echo hi" }] }).pipe(
      Effect.forkChild
    )
    yield* fake.waitFor((c) => c.type === "input")
    return yield* fake.conversation
  })

describe("client MCP servers", () => {
  it.live("registers their tools with Letta and runs Letta's calls against them (v2)", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const created = yield* client.request("session/new", { cwd, mcpServers: [v2Server] })
      const sessionId = created.result.sessionId as string
      assert.isUndefined(
        pipe(
          yield* Ref.get(fake.commands),
          Arr.findFirst((c) => c.type === "runtime_start"),
          Option.getOrUndefined
        )
      )

      const conversation = yield* firstPrompt(client, fake, sessionId)
      const runtimeStart = pipe(
        yield* Ref.get(fake.commands),
        Arr.findFirst((c) => c.type === "runtime_start"),
        Option.getOrUndefined
      ) as any
      assert.deepStrictEqual(toolNames(runtimeStart), [
        "mcp__fixture__echo",
        "mcp__fixture__add",
        "mcp__fixture__reveal",
        "mcp__fixture__roots"
      ])
      assert.strictEqual(runtimeStart.external_tools[0].tools[0].auto_background, false)

      yield* fake.emit(Fake.delta(conversation, {
        message_type: "tool_call_message",
        id: "m1",
        tool_call: { tool_call_id: "call-1", name: "mcp__fixture__echo", arguments: "{\"text\":\"hi\"}" }
      }))
      const toolCall = yield* client.update((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "call-1")
      assert.strictEqual(toolCall.title, "fixture: Echo")
      assert.strictEqual(toolCall.kind, "read")

      yield* fake.emit(callRequest(conversation, "1", "mcp__fixture__echo", { text: "hi" }))
      const response = (yield* fake.waitFor(isResponse("1"))) as any
      assert.deepStrictEqual(response.result, { content: [{ type: "text", text: "hi" }] })

      // The server's roots are the session's working directory.
      yield* fake.emit(callRequest(conversation, "2", "mcp__fixture__roots", {}))
      const roots = (yield* fake.waitFor(isResponse("2"))) as any
      const parsed = yield* Schema.decodeUnknownEffect(RootNames)(roots.result.content[0].text)
      assert.strictEqual(parsed[0]?.name, "fixtures")
    }))

  it.live("re-registers tools when a server's tool list changes", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      const created = yield* client.request("session/new", { cwd, mcpServers: [v1Server] })
      const sessionId = created.result.sessionId as string
      const conversation = yield* firstPrompt(client, fake, sessionId)

      yield* fake.emit(callRequest(conversation, "r", "mcp__fixture__reveal", {}))
      const update = (yield* fake.waitFor((c) => c.type === "runtime_external_tools_update")) as any
      assert.deepStrictEqual(update.updates[0].runtimes, [Fake.runtime(conversation)])
      assert.include(toolNames(update.updates[0]), "mcp__fixture__secret")

      yield* fake.emit(callRequest(conversation, "s", "mcp__fixture__secret", {}))
      const response = (yield* fake.waitFor(isResponse("s"))) as any
      assert.deepStrictEqual(response.result, { content: [{ type: "text", text: "42" }] })
    }))

  it.live("starts the session without servers that fail, and says so", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", { ...initializeHybrid, info: { name: "other-client", version: "1.0.0" } })
      const created = yield* client.request("session/new", {
        cwd,
        mcpServers: [v2Server, { type: "stdio", name: "broken", command: "/nonexistent/server", args: [], env: [] }]
      })
      assert.isString(created.result.sessionId)
      const notice = yield* client.update((u) => u.sessionUpdate === "notice")
      assert.strictEqual(notice.severity, "warning")
      assert.strictEqual(notice.title, "MCP server \"broken\" is unavailable")
      yield* firstPrompt(client, fake, created.result.sessionId)
      const runtimeStart = pipe(
        yield* Ref.get(fake.commands),
        Arr.findFirst((c) => c.type === "runtime_start"),
        Option.getOrUndefined
      ) as any
      assert.include(toolNames(runtimeStart), "mcp__fixture__echo")
    }))

  it.live("tells T3 Code about a failed server with a tool call, which it shows", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      yield* client.request("session/new", {
        cwd,
        mcpServers: [{ type: "stdio", name: "broken", command: "/nonexistent/server", args: [], env: [] }]
      })
      const row = yield* client.update((u) => u.sessionUpdate === "tool_call_update")
      assert.strictEqual(row.title, "MCP server \"broken\" is unavailable")
      assert.strictEqual(row.status, "completed")
      assert.match(row.toolCallId, /^notice-[0-9a-f-]{36}-1$/)
      assert.isFalse(Arr.some(yield* client.updates, (u) => u.sessionUpdate === "notice"))
    }))

  it.live("starts without external tools when the client offers no servers", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      const created = yield* client.request("session/new", { cwd: "/work", mcpServers: [] })
      yield* firstPrompt(client, fake, created.result.sessionId)
      const runtimeStart = pipe(
        yield* Ref.get(fake.commands),
        Arr.findFirst((c) => c.type === "runtime_start"),
        Option.getOrUndefined
      ) as any
      assert.notProperty(runtimeStart, "external_tools")
    }))
})
