/**
 * MCP over ACP (the unstable `acp` MCP transport of ACP v2) is not served, for
 * issue #16. The decision and its evidence are under "MCP over ACP" in
 * docs/decisions/0002-acp-v2-preview-assessment.md.
 *
 * `fixtures/t3-mcp-negotiation.json` holds what T3 Code and lacp exchanged in
 * `npm run smoke:t3` (`observed`), and the entry and methods T3 Code would use
 * if lacp advertised `session.mcp.acp` (`read`, from its source).
 *
 * What these tests hold:
 *
 * - lacp advertises `session.mcp.stdio` and `session.mcp.http` and nothing
 *   else, which is what keeps T3 Code on its stdio server.
 * - A server offered only over ACP is skipped. The session opens with the
 *   other servers, the log names the server and the reason, and no `mcp/*`
 *   request is ever sent to the client, whose draft lacp does not know.
 * - A skipped entry is logged by name and transport only. Its `env` and
 *   `headers` may hold credentials.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, FileSystem, Option, Path, pipe, Ref, Schema, String as Str } from "effect"
import * as Mcp from "../src/acp/Mcp.ts"
import { initializeV1, start } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { observed } from "./helpers/Observed.ts"

const SECRET = "Bearer not-a-real-token"

/** The session directory, the captured exchange, and the entries built from them. */
const setup = Effect.gen(function*() {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const server = yield* path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))
  const captured = yield* fs.readFileString(
    yield* path.fromFileUrl(new URL("./fixtures/t3-mcp-negotiation.json", import.meta.url))
  )
  const fixture = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Any))(captured)
  return {
    // stdio servers start in the session's cwd, so it has to exist.
    cwd: path.dirname(server),
    fixture,
    /** The entry T3 Code sends in place of its stdio server once an agent advertises `session.mcp.acp`. */
    acpServer: fixture.read.t3CodeWithAcpAdvertised.mcpServers[0],
    stdioServer: { type: "stdio", name: "fixture", command: process.execPath, args: [server], env: [] }
  }
}).pipe(Effect.provide(NodeServices.layer))

/** Entries lacp skips that carry a credential: a deprecated transport, a malformed one, an unknown one. */
const sseServer = {
  type: "sse",
  name: "old",
  url: "http://127.0.0.1:9/sse",
  headers: [{ name: "Authorization", value: SECRET }]
}
const malformedServer = { type: "http", name: "no-url", headers: [{ name: "Authorization", value: SECRET }] }
const futureServer = { type: "websocket", name: "later", token: SECRET }

const toolNames = (command: any): ReadonlyArray<string> =>
  (command.external_tools ?? []).flatMap((group: any) => group.tools.map((tool: any) => tool.name))

/** Sends the session's first prompt, which starts its runtime, and returns the `runtime_start` Letta got. */
const runtimeStart = (client: Effect.Success<ReturnType<typeof start>>, fake: Fake.FakeLetta, sessionId: string) =>
  Effect.gen(function*() {
    yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }).pipe(
      Effect.forkChild
    )
    yield* fake.waitFor((c) => c.type === "input")
    return pipe(
      yield* Ref.get(fake.commands),
      Arr.findFirst((c) => c.type === "runtime_start"),
      Option.getOrUndefined
    ) as any
  })

const mcpMethods = (client: Effect.Success<ReturnType<typeof start>>) =>
  Effect.gen(function*() {
    const sent = Arr.appendAll(yield* client.agentRequests, yield* client.agentNotifications)
    return pipe(
      sent,
      Arr.map((message) => message.method ?? ""),
      Arr.filter((method) => Str.startsWith(method, "mcp/"))
    )
  })

describe("MCP over ACP is not served", () => {
  it.live("T3 Code is told stdio and http only, as captured, and so offers its server over stdio", () =>
    Effect.gen(function*() {
      const { fixture } = yield* setup
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", fixture.observed.initialize.request)
      assert.strictEqual(reply.result.protocolVersion, 2)
      assert.deepStrictEqual(reply.result.capabilities.session.mcp, { stdio: {}, http: {} })
      assert.deepStrictEqual(
        reply.result.capabilities.session.mcp,
        fixture.observed.initialize.response.capabilities.session.mcp
      )

      // What T3 Code sent in answer: one stdio server, which lacp takes whole.
      const configs = yield* Mcp.fromWire(2, fixture.observed.mcpServers)
      assert.deepStrictEqual(Arr.map(configs, (c) => [c._tag, c.name]), [["Stdio", "t3-code"]])
      assert.strictEqual(fixture.observed.mcpMethodFrames, 0)
    }))

  it.live("a v1 client is not told of an `acp` transport either", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", initializeV1)
      assert.deepStrictEqual(reply.result.agentCapabilities.mcpCapabilities, { http: true, sse: false })
    }))

  it.live("skips a server offered over ACP, says so by name, and sends the client no `mcp/*` method (v2)", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const { acpServer, cwd, fixture, stdioServer } = yield* setup
        const fake = yield* Fake.make
        const client = yield* start(fake)
        yield* client.request("initialize", fixture.observed.initialize.request)
        const created = yield* client.request("session/new", {
          cwd,
          mcpServers: [acpServer, stdioServer, sseServer, malformedServer, futureServer]
        })
        assert.isString(created.result.sessionId)

        // The stdio server next to it is bridged as before.
        const started = yield* runtimeStart(client, fake, created.result.sessionId)
        assert.deepStrictEqual(toolNames(started), [
          "mcp__fixture__echo",
          "mcp__fixture__add",
          "mcp__fixture__reveal",
          "mcp__fixture__roots"
        ])

        const warnings = pipe(
          seen.lines,
          Arr.filter((line) => line.level === "Warn"),
          Arr.map((line) => line.message),
          Arr.filter((message) => Str.startsWith(message, "Skipping"))
        )
        assert.deepStrictEqual(warnings, [
          "Skipping MCP server \"t3-code\": MCP over ACP (transport \"acp\") is not supported; lacp connects stdio and http servers",
          "Skipping MCP server \"old\": the SSE transport is not supported",
          "Skipping MCP server \"no-url\": malformed entry",
          "Skipping MCP server \"later\": unknown transport \"websocket\""
        ])
        // Debug and above: the trace level, which quotes whole frames, is off by default.
        assert.isFalse(Arr.some(seen.lines, (line) => Str.includes(line.message, "not-a-real-token")))
        assert.deepStrictEqual(yield* mcpMethods(client), [])
      })
    ))

  it.live("a session whose only server is offered over ACP opens without external tools (v1, resume, fork)", () =>
    Effect.gen(function*() {
      const { acpServer, cwd, fixture } = yield* setup
      const fake = yield* Fake.make
      const v1 = yield* start(fake)
      yield* v1.request("initialize", initializeV1)
      const created = yield* v1.request("session/new", { cwd, mcpServers: [acpServer] })
      assert.notProperty(yield* runtimeStart(v1, fake, created.result.sessionId), "external_tools")
      assert.deepStrictEqual(yield* mcpMethods(v1), [])

      const fake2 = yield* Fake.make
      const v2 = yield* start(fake2)
      yield* v2.request("initialize", fixture.observed.initialize.request)
      const first = yield* v2.request("session/new", { cwd, mcpServers: [acpServer] })
      const sessionId = first.result.sessionId as string
      assert.isString(sessionId)
      const resumed = yield* v2.request("session/resume", { sessionId, cwd, mcpServers: [acpServer] })
      assert.isUndefined(resumed.error)
      const forked = yield* v2.request("session/fork", { sessionId, cwd, mcpServers: [acpServer] })
      assert.isUndefined(forked.error)
      assert.deepStrictEqual(yield* mcpMethods(v2), [])
    }))

  it.effect("names a skipped entry by its server and transport, never by its other fields", () =>
    Effect.gen(function*() {
      const { acpServer } = yield* setup
      assert.strictEqual(
        Mcp.skipReason(acpServer),
        "Skipping MCP server \"t3-code\": MCP over ACP (transport \"acp\") is not supported; lacp connects stdio and http servers"
      )
      assert.strictEqual(
        Mcp.skipReason({ type: "acp", serverId: "x" }),
        "Skipping an unnamed MCP server: MCP over ACP (transport \"acp\") is not supported; lacp connects stdio and http servers"
      )
      assert.strictEqual(
        Mcp.skipReason({ name: "plain", args: [SECRET] }),
        "Skipping MCP server \"plain\": malformed entry"
      )
      assert.strictEqual(Mcp.skipReason("not an object"), "Skipping an unnamed MCP server: malformed entry")
      assert.strictEqual(
        Mcp.skipReason({ name: 7, type: "http", url: 1, headers: SECRET }),
        "Skipping an unnamed MCP server: malformed entry"
      )
    }))
})
