/**
 * End-to-end: the full server against a real Letta Code install, using Letta's
 * offline deterministic backend (no network, no credentials).
 *
 * Opt-in: set LACP_E2E_LETTA to a `letta` executable (or `letta.js`), e.g.
 *
 *   LACP_E2E_LETTA=$(command -v letta) npm test
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  pipe,
  Predicate,
  PubSub,
  Record as Rec,
  Redacted,
  References,
  Result,
  Schedule,
  Schema,
  String as Str
} from "effect"
import { fileURLToPath } from "node:url"
import { LacpConfig, type LacpConfigShape, type LettaRuntime } from "../src/Config.ts"
import { Host } from "../src/Host.ts"
import { layerWebSocket, LettaAppServer, type LettaConnection } from "../src/letta/AppServer.ts"
import * as Dropped from "../src/letta/Dropped.ts"
import { LettaExecutable } from "../src/letta/Executable.ts"
import * as History from "../src/letta/History.ts"
import {
  ConversationListResponse,
  ConversationRetrieveResponse,
  type RuntimeScope,
  RuntimeStartResponse
} from "../src/letta/Protocol.ts"
import { NO_STORED_RESULT } from "../src/letta/Translator.ts"
import {
  allowOnce,
  initializeHybrid,
  initializeV1,
  startWith,
  type TestClient,
  unanswered
} from "./helpers/AcpClient.ts"
import {
  type Backend,
  bunAvailable,
  createAgent,
  serveFixture,
  serveScriptedModel,
  setContextWindow
} from "./helpers/E2eProcess.ts"
import { noisePng, png, wav } from "./helpers/Media.ts"
import { observed } from "./helpers/Observed.ts"

const mcpFixture = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url))
const scriptedModel = fileURLToPath(new URL("./fixtures/scripted-model.mjs", import.meta.url))
const refusingLetta = fileURLToPath(new URL("./fixtures/refusing-letta.mjs", import.meta.url))

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/** Opt-in switch, read before the suite is registered. */
const letta = Option.getOrUndefined(Effect.runSync(Config.option(Config.String("LACP_E2E_LETTA"))))

const realLetta = LettaAppServer.layer.pipe(Layer.provide(LettaExecutable.layer), Layer.provide(layerWebSocket))

// The v2 cases anchor on each prompt's echoed `user_message`, so they turn the echo on.
/** A scoped temporary directory. Removal retries: on Windows a just-killed Letta Code can hold it for a moment. */
const tempDirectory = (prefix: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix }),
      (dir) =>
        fs.remove(dir, { recursive: true, force: true }).pipe(
          Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
          Effect.ignore
        )
    )
  })

/** A fresh host: a home directory, a project, Letta's environment, and (unless told otherwise) an agent made in it. */
const makeHost = (
  backend: Backend = { _tag: "Deterministic" },
  agent: "configured" | "discovered" | "none" | { readonly configured: string } = "configured"
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* tempDirectory("lacp-e2e-home-")
    const cwd = yield* tempDirectory("lacp-e2e-project-")
    const env = {
      PATH: yield* Config.String("PATH").pipe(Config.withDefault("")),
      HOME: home,
      DISABLE_AUTOUPDATER: "1",
      LETTA_CODE_TELEM: "0",
      DO_NOT_TRACK: "1",
      LETTA_BASE_URL: "http://127.0.0.1:9",
      ...(backend._tag === "Model"
        ? { LMSTUDIO_BASE_URL: backend.lmStudioUrl }
        : { LETTA_LOCAL_BACKEND_EXECUTOR: "deterministic-reflection" })
    }
    const made = agent === "configured" || agent === "discovered"
      ? yield* createAgent(letta, env, cwd, backend)
      : undefined
    if (agent === "discovered") {
      yield* fs.makeDirectory(path.join(cwd, ".letta"), { recursive: true })
      yield* fs.writeFileString(
        path.join(cwd, ".letta", "settings.local.json"),
        yield* encodeJson({ lastAgent: made })
      )
    }
    const agentId = agent === "configured" ?
      Option.fromUndefinedOr(made)
      : Predicate.isObject(agent) ?
      Option.some(agent.configured)
      : Option.none<string>()
    return { home, cwd, env, path, backend, agent: made, agentId }
  })

type E2eHost = Effect.Success<ReturnType<typeof makeHost>>

/** What lacp is configured with, and the host it sees, on `host`. */
const optionsOn = (host: E2eHost, lettaRuntime: LettaRuntime = "node") => ({
  config: {
    auth: "local" as const,
    agentId: host.agentId,
    lettaPath: Option.fromUndefinedOr(letta),
    lettaRuntime,
    echoPrompts: true,
    permissionMode: Option.some("standard" as const),
    ...(host.backend._tag === "Model" ? { model: Option.some("lmstudio/mock-model") } : {})
  },
  host: {
    cwd: host.cwd,
    home: host.home,
    env: host.env,
    execPath: process.execPath,
    platform: process.platform
  }
})

/**
 * An lacp on `host`, with its own App Server. Closing the scope it is started
 * in stops both, as ending the lacp process does: started again on the same
 * host, lacp has only what it and Letta Code stored there.
 */
const serveOn = (host: E2eHost, lettaRuntime: LettaRuntime = "node") =>
  startWith(realLetta, optionsOn(host, lettaRuntime))

/** The server on a fresh host (see {@link makeHost} for the agent). */
const startReal = (
  lettaRuntime: LettaRuntime = "node",
  backend: Backend = { _tag: "Deterministic" },
  agent: "configured" | "discovered" | "none" | { readonly configured: string } = "configured"
) =>
  Effect.gen(function*() {
    const host = yield* makeHost(backend, agent)
    const client = yield* serveOn(host, lettaRuntime)
    return { client, cwd: host.cwd, path: host.path, agent: host.agent }
  })

/** The messages a client was sent, in order, one entry per message: a live prompt and a replayed one read alike. */
const messageIds = (updates: ReadonlyArray<any>) =>
  pipe(
    Arr.flatMap(
      updates,
      (u): Array<{ readonly kind: string; readonly messageId: string }> =>
        u.sessionUpdate === "user_message" || u.sessionUpdate === "user_message_chunk"
          ? [{ kind: "user", messageId: u.messageId }]
          : u.sessionUpdate === "agent_thought_chunk"
          ? [{ kind: "thought", messageId: u.messageId }]
          : u.sessionUpdate === "agent_message_chunk"
          ? [{ kind: "agent", messageId: u.messageId }]
          : []
    ),
    Arr.dedupeAdjacentWith((a, b) => a.kind === b.kind && a.messageId === b.messageId)
  )

/** A conversation's stored rows as Letta returns them, oldest first. */
const rowsOf = (conn: LettaConnection, conversationId: string) =>
  History.read(conn, conversationId, { rows: 10_000, grace: Dropped.graceOf(conn, Option.none()) }).pipe(
    Effect.map((read): ReadonlyArray<any> =>
      Arr.flatMap(Arr.reverse(read.entries), (entry) => entry._tag === "Row" ? [entry.row] : [])
    )
  )

/** What the id tests read of a stored message. */
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
  id: Schema.String,
  message_type: Schema.String,
  otid: Schema.optional(Schema.NullOr(Schema.String))
})))

/** `input_accepted`, with the field Letta Code sets on an id it has already taken. */
const InputReceipt = Schema.Struct({
  success: Schema.optional(Schema.Boolean),
  accepted: Schema.Boolean,
  disposition: Schema.optional(Schema.String),
  duplicate_owner_live: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String))
})

describe.skipIf(letta === undefined)("end-to-end with Letta Code", () => {
  it.live("ACP v2: prompt, approval, terminal output, list and resume with replay", () =>
    Effect.gen(function*() {
      const { client, cwd } = yield* startReal()
      yield* client.setPermissionPolicy(allowOnce)
      const init = yield* client.request("initialize", initializeHybrid)
      assert.strictEqual(init.result.protocolVersion, 2)

      const created = yield* client.request("session/new", { cwd })
      const sessionId = created.result.sessionId as string
      // The conversation is created with the first prompt; the session has lacp's id until then and after.
      assert.match(sessionId, /^lacp-/)
      assert.strictEqual(
        created.result.configOptions.find((o: any) => o.configId === "mode")?.currentValue,
        "standard"
      )

      const first = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] })
      assert.isString(first.result.messageId)
      yield* client.update((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "pong")
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")

      // Letta may still be finishing background work (e.g. reflection) from the first
      // turn, so anchor on the second prompt's own user message.
      const second = yield* client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "please inspect $TRANSCRIPT_PATH" }]
      })
      yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === second.result.messageId)
      const from = pipe(
        yield* client.updates,
        Arr.findFirstIndex((u) => u.messageId === second.result.messageId),
        Option.getOrElse(() => -1)
      )
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
      const turn = (yield* client.updates).slice(from)
      assert.isTrue(Arr.some(turn, (u) => u.sessionUpdate === "state_update" && u.state === "requires_action"))
      assert.isTrue(Arr.some(turn, (u) => u.sessionUpdate === "terminal_update" && u.command !== undefined))
      assert.isTrue(
        Arr.some(
          turn,
          (u) => u.sessionUpdate === "tool_call_update" && (u.status === "completed" || u.status === "failed")
        )
      )
      const [permission] = yield* client.agentRequests
      assert.strictEqual(permission?.method, "session/request_permission")
      // Letta Code cannot stop one tool call or one shell command, so neither is offered (#18, #19).
      assert.isFalse(Arr.some(turn, (u) => u.capabilities !== undefined))
      const terminalId = pipe(
        Arr.findFirst(turn, (u) => u.sessionUpdate === "terminal_update"),
        Option.map((u) => u.terminalId as string),
        Option.getOrThrow
      )
      assert.strictEqual(
        (yield* client.request("tool_call/cancel", { sessionId, toolCallId: terminalId })).error?.code,
        -32601
      )
      assert.strictEqual((yield* client.request("terminal/cancel", { sessionId, terminalId })).error?.code, -32601)

      const listed = yield* client.request("session/list", { cwd })
      assert.include(listed.result.sessions.map((s: any) => s.sessionId), sessionId)

      // Closed first, so resuming finds the conversation behind the id again and attaches to it.
      yield* client.request("session/close", { sessionId })
      const resumedFrom = (yield* client.updates).length
      const resumed = yield* client.request("session/resume", { sessionId, cwd, replayFrom: { type: "start" } })
      assert.isDefined(resumed.result.configOptions)
      const replayed = (yield* client.updates).slice(resumedFrom)
      assert.isTrue(
        Arr.some(replayed, (u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "pong")
      )
      assert.isTrue(
        Arr.some(replayed, (u) => u.sessionUpdate === "user_message_chunk" && u.content.text.includes("hello"))
      )
      // One marker, after the last of the history; each message is emptied under the id of its first chunk.
      const kinds = Arr.map(replayed, (u) => u.sessionUpdate as string)
      assert.strictEqual(Arr.filter(kinds, (kind) => kind === "replay_complete").length, 1)
      const marker = Option.getOrThrow(Arr.findFirstIndex(kinds, (kind) => kind === "replay_complete"))
      assert.deepStrictEqual(Arr.filter(Arr.drop(kinds, marker), Str.includes("message")), [])
      const firstChunk = Option.getOrThrow(
        Arr.findFirstIndex(replayed, (u) => u.sessionUpdate === "user_message_chunk")
      )
      assert.deepStrictEqual(replayed[firstChunk - 1], {
        sessionUpdate: "user_message",
        messageId: replayed[firstChunk].messageId,
        content: []
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  // The diagnostics of a real turn: Letta Code's own acknowledgement, runs, approval and tool
  // call end up in one summary, and the App Server calls behind it are spans of their own.
  it.live(
    "a turn's diagnostics: its summary, its waits, its span and the calls behind it",
    () =>
      observed((seen) =>
        Effect.gen(function*() {
          const { client, cwd } = yield* startReal()
          yield* client.setPermissionPolicy(allowOnce)
          yield* client.request("initialize", initializeHybrid)
          const sessionId = (yield* client.request("session/new", { cwd })).result.sessionId as string
          const receipt = yield* client.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "please inspect $TRANSCRIPT_PATH" }]
          })
          yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")

          const ends = Arr.filter(seen.lines, (line) => Str.startsWith(line.message, "The turn ended"))
          assert.lengthOf(ends, 1)
          const summary = ends[0]?.annotations ?? {}
          assert.include(summary, {
            session: sessionId,
            turn: receipt.result.messageId,
            outcome: "end_turn",
            ended_by: "letta"
          })
          // The first prompt created the conversation: the longest wait of this turn, and the first named.
          assert.match(String(summary["waits"]), /^setup \S/)
          assert.match(String(summary["runs"]), /\S/)
          assert.match(String(summary["conversation"]), /\S/)
          for (const key of ["elapsed", "accepted", "first_output"]) assert.isString(summary[key], key)

          const turns = Arr.filter(seen.spans, (span) => span.name === "Agent.turn")
          assert.lengthOf(turns, 1)
          assert.strictEqual(turns[0]?.status._tag, "Ended")
          // The client approved a tool call, and the tool ran: the span has both waits, however short.
          assert.strictEqual(turns[0]?.attributes.get("wait.approval.count"), 1)
          assert.strictEqual(turns[0]?.attributes.get("wait.tool.count"), 1)
          const called = pipe(
            seen.spans,
            Arr.filter((span) => span.name === "LettaAppServer.call"),
            Arr.map((span) => `${String(span.attributes.get("command"))}: ${String(span.attributes.get("outcome"))}`)
          )
          assert.includeMembers(called, ["runtime_start: ok", "input: ok"])
          // The command the model asked to run is tool input: it is in no log line and no span.
          const holds = (value: unknown) => Str.includes(String(value), "TRANSCRIPT_PATH")
          assert.isFalse(
            Arr.some(seen.lines, (line) =>
              // Letta Code's own output is logged as it is, at debug; lacp's diagnostics are the other lines.
              !Str.startsWith(line.message, "[letta]") &&
              (holds(line.message) || Arr.some(Rec.values(line.annotations), holds)))
          )
          assert.isFalse(Arr.some(seen.spans, (span) => Arr.some(Arr.fromIterable(span.attributes.values()), holds)))
        }).pipe(Effect.scoped)
      ).pipe(Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live("ACP v2: the client's MCP servers are registered with Letta as external tools", () =>
    Effect.gen(function*() {
      const { client, cwd } = yield* startReal()
      yield* client.request("initialize", initializeHybrid)
      // Letta validates every tool definition in runtime_start; a rejected one fails session/new.
      const created = yield* client.request("session/new", {
        cwd,
        mcpServers: [{ type: "stdio", name: "fixture", command: process.execPath, args: [mcpFixture], env: [] }]
      })
      assert.isUndefined(created.error)
      const sessionId = created.result.sessionId as string
      const reply = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello" }] })
      yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === reply.result.messageId)
      yield* client.update((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "pong")
      // T3 Code gets notices as tool calls: none may report the server as unavailable.
      assert.isFalse(
        Arr.some(yield* client.updates, (u) => u.sessionUpdate === "notice" || /unavailable/.test(u.title ?? ""))
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  it.live("runs Letta Code under Bun with LACP_LETTA_RUNTIME=bun", (context) =>
    Effect.gen(function*() {
      if (!(yield* bunAvailable)) context.skip()
      const { client, cwd } = yield* startReal("bun")
      yield* client.request("initialize", initializeV1)
      const created = yield* client.request("session/new", { cwd, mcpServers: [] })
      const reply = yield* client.request("session/prompt", {
        sessionId: created.result.sessionId,
        prompt: [{ type: "text", text: "hello" }]
      })
      assert.deepStrictEqual(reply.result, { stopReason: "end_turn" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  it.live(
    "ACP v2: a turn that starts a background subagent ends after the subagent's report",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const { client, cwd } = yield* startReal("node", { _tag: "Model", lmStudioUrl })
        yield* client.request("initialize", initializeHybrid)
        const sessionId = (yield* client.request("session/new", { cwd })).result.sessionId as string
        yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "SPAWN_WORKER" }] })
        // Letta Code reports the subagent's final state only while the turn that started it runs.
        const ended = yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle").pipe(
          Effect.timeout("60 seconds")
        )
        assert.strictEqual(ended.stopReason, "end_turn")
        const texts = pipe(
          yield* client.updates,
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u) => u.content.text)
        )
        assert.deepStrictEqual(texts, ["Started a worker; it will report back.", "Here is the listing: a.txt b.txt"])
        assert.isFalse(Arr.some(yield* client.updates, (u) => u.sessionUpdate === "user_message_chunk"))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  it.live("refuses a session with no agent to use, and leaves the project alone", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { client, cwd } = yield* startReal("node", { _tag: "Deterministic" }, "none")
      yield* client.request("initialize", initializeHybrid)
      const created = yield* client.request("session/new", { cwd })
      assert.strictEqual(created.error?.code, -32002)
      assert.include(created.error?.message, "LETTA_AGENT_ID")
      assert.deepStrictEqual(yield* fs.readDirectory(cwd), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  it.live("refuses a configured agent Letta Code does not have, without falling back", () =>
    Effect.gen(function*() {
      const { client, cwd } = yield* startReal(
        "node",
        { _tag: "Deterministic" },
        { configured: "agent-00000000-0000-4000-8000-000000000000" }
      )
      yield* client.request("initialize", initializeHybrid)
      const created = yield* client.request("session/new", { cwd })
      assert.strictEqual(created.error?.code, -32002)
      assert.include(created.error?.message, "agent-00000000-0000-4000-8000-000000000000")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  it.live("uses the agent found in the project's Letta settings", () =>
    Effect.gen(function*() {
      const { client, cwd, agent } = yield* startReal("node", { _tag: "Deterministic" }, "discovered")
      yield* client.request("initialize", initializeV1)
      const created = yield* client.request("session/new", { cwd, mcpServers: [] })
      const reply = yield* client.request("session/prompt", {
        sessionId: created.result.sessionId,
        prompt: [{ type: "text", text: "hello" }]
      })
      assert.deepStrictEqual(reply.result, { stopReason: "end_turn" })
      const listed = yield* client.request("session/list", { cwd })
      assert.strictEqual(listed.result.sessions.length, 1)
      assert.isDefined(agent)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  it.live("ACP v1: session/prompt resolves with end_turn", () =>
    Effect.gen(function*() {
      const { client, cwd } = yield* startReal()
      yield* client.request("initialize", initializeV1)
      const created = yield* client.request("session/new", { cwd, mcpServers: [] })
      const reply = yield* client.request("session/prompt", {
        sessionId: created.result.sessionId,
        prompt: [{ type: "text", text: "hello" }]
      })
      assert.deepStrictEqual(reply.result, { stopReason: "end_turn" })
      assert.isTrue(
        Arr.some(yield* client.updates, (u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "pong")
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 180_000)

  // Issue #36. On a real Letta Code the time between the `input` and its receipt is a millisecond or
  // two and cannot be held open, so no test can be sure to land a cancel in it (the tests on the fake
  // Letta do that, in prompt-interruption.test.ts). This sends the cancel right behind the prompt, which
  // puts it in or next to that window, and checks what must hold wherever it lands: the prompt is
  // answered, the turn Letta took ends cancelled without its answer, and the next prompt runs.
  it.live(
    "ACP v2: a prompt cancelled the moment it is sent leaves the session idle and ready for the next one",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        const client = yield* serveOn(host)
        yield* client.request("initialize", initializeHybrid)
        const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
        const isIdle = (u: any) => u.sessionUpdate === "state_update" && u.state === "idle"
        // The conversation exists after this turn, so the next prompt goes straight to Letta.
        yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "THINK_ALOUD one" }] })
        yield* client.update(isIdle)
        // Every update of the first turn is recorded once the server has answered this.
        yield* client.dispatched

        const from = (yield* client.updates).length
        const slow = yield* client.start("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "SLOW_ANSWER two" }]
        })
        yield* client.notify("session/cancel", { sessionId })
        const answer = yield* slow.response
        if (answer.error === undefined) {
          // Letta was sent the prompt: it is inserted, and its turn ends cancelled.
          assert.isString(answer.result.messageId)
          assert.strictEqual((yield* client.update(isIdle, from)).stopReason, "cancelled")
        } else {
          // The cancel came before the prompt was sent: Letta never got it.
          assert.strictEqual(answer.error.code, -32800)
        }

        const next = yield* client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "THINK_ALOUD three" }]
        })
        yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === next.result.messageId)
        const mark = pipe(
          yield* client.updates,
          Arr.findFirstIndex((u) => u.messageId === next.result.messageId),
          Option.getOrElse(() => 0)
        )
        yield* client.update((u) => isIdle(u) && u.stopReason === "end_turn", mark)
        const said = pipe(
          (yield* client.updates).slice(from),
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u): string => u.content.text)
        )
        assert.include(said, "Thought about it.")
        assert.notInclude(said, "Slow answer.")
        assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // The same for the report in #36 itself: a v1 prompt whose request is cancelled right behind it.
  it.live(
    "ACP v1: a prompt whose request is cancelled the moment it is sent leaves the session idle and ready",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        const client = yield* serveOn(host)
        yield* client.request("initialize", initializeV1)
        const sessionId = (yield* client.request("session/new", { cwd: host.cwd, mcpServers: [] })).result
          .sessionId as string
        const prompt = (value: string) => ({ sessionId, prompt: [{ type: "text", text: value }] })
        assert.deepStrictEqual((yield* client.request("session/prompt", prompt("THINK_ALOUD one"))).result, {
          stopReason: "end_turn"
        })

        const from = (yield* client.updates).length
        const slow = yield* client.start("session/prompt", prompt("SLOW_ANSWER two"))
        yield* client.notify("$/cancel_request", { requestId: slow.id })
        assert.strictEqual((yield* slow.response).error?.code, -32800)
        // The turn Letta took, if it took one, ends without waiting for the slow answer.
        yield* client.agent.foreground(sessionId).pipe(
          Effect.repeat({ until: (state) => state === "idle", schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("2 seconds")
        )

        assert.deepStrictEqual((yield* client.request("session/prompt", prompt("THINK_ALOUD three"))).result, {
          stopReason: "end_turn"
        })
        const said = pipe(
          (yield* client.updates).slice(from),
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u): string => u.content.text)
        )
        assert.include(said, "Thought about it.")
        assert.notInclude(said, "Slow answer.")
        assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // ACP v2 wants a replayed message to carry the id it had live: a user message the `messageId` of its
  // prompt receipt, also after the agent restarts. lacp sends that id to Letta as `client_message_id`
  // and replays `otid ?? id`, so this holds only while Letta Code stores the one as the other.
  it.live(
    "ACP v2: replayed messages keep their live ids, in the same lacp and in a new one",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        const resume = (client: TestClient, sessionId: string) =>
          Effect.gen(function*() {
            const from = (yield* client.updates).length
            const resumed = yield* client.request("session/resume", {
              sessionId,
              cwd: host.cwd,
              replayFrom: { type: "start" }
            })
            assert.isUndefined(resumed.error)
            return messageIds((yield* client.updates).slice(from))
          })

        const first = yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
          const receipts: Array<string> = []
          for (const text of ["THINK_ALOUD one", "THINK_ALOUD two"]) {
            const receipt = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
            const messageId = receipt.result.messageId as string
            receipts.push(messageId)
            yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
            const from = pipe(
              yield* client.updates,
              Arr.findFirstIndex((u) => u.messageId === messageId),
              Option.getOrElse(() => 0)
            )
            yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
          }
          const live = messageIds(yield* client.updates)
          // Each turn: the prompt under its receipt's id, then a thought and a message with ids of Letta's.
          assert.deepStrictEqual(Arr.map(live, (m) => m.kind), ["user", "thought", "agent", "user", "thought", "agent"])
          assert.deepStrictEqual(
            pipe(live, Arr.filter((m) => m.kind === "user"), Arr.map((m) => m.messageId)),
            receipts
          )
          assert.strictEqual(new Set(Arr.map(live, (m) => m.messageId)).size, live.length)

          yield* client.request("session/close", { sessionId })
          assert.deepStrictEqual(yield* resume(client, sessionId), live)
          yield* client.request("session/close", { sessionId })
          assert.deepStrictEqual(yield* resume(client, sessionId), live)
          return { sessionId, live }
        }).pipe(Effect.scoped)

        // A new lacp and a new App Server on the same home: only what was stored is left.
        yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          assert.deepStrictEqual(yield* resume(client, first.sessionId), first.live)
        }).pipe(Effect.scoped)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // Letta's question tool, end to end: the model asks, the client answers the form, and the answer
  // (or the dismissal) is in the next request the model gets. The scripted model repeats what it was told.
  it.live(
    "ACP v2: the model's question is a form, and the client's answer reaches the model",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        const client = yield* serveOn(host)
        // Forms stay open until the test answers them.
        yield* client.setPermissionPolicy(unanswered)
        yield* client.request("initialize", initializeHybrid)
        const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string

        /** One prompt that makes the model ask; the form is answered with `result` once the session waits for it. */
        const exchange = (words: string, result: unknown) =>
          Effect.gen(function*() {
            const asked = (yield* client.agentRequests).length
            const receipt = yield* client.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: words }]
            })
            const messageId = receipt.result.messageId as string
            yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
            const from = pipe(
              yield* client.updates,
              Arr.findFirstIndex((u) => u.messageId === messageId),
              Option.getOrElse(() => 0)
            )
            // Letta's own turn ends with the question open: the session waits for the user.
            yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action", from)
            const requests = Arr.drop(yield* client.agentRequests, asked)
            assert.deepStrictEqual(Arr.map(requests, (m) => m.method), ["elicitation/create"])
            const form = Option.getOrThrow(Arr.head(requests))
            assert.strictEqual(form.params.sessionId, sessionId)
            assert.strictEqual(form.params.mode, "form")
            assert.strictEqual(form.params.message, "Which library should we use?")
            assert.deepStrictEqual(form.params.requestedSchema.properties.q1, {
              type: "string",
              title: "Library",
              description: "Which library should we use?",
              oneOf: [
                { const: "Effect", title: "Effect", description: "Typed effects" },
                { const: "Plain promises", title: "Plain promises", description: "No dependency" }
              ]
            })
            yield* client.respond(form.id, result)
            const ended = yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
            assert.strictEqual(ended.stopReason, "end_turn")
            // The recorded updates trail the messages by a step; a round trip lets them catch up.
            yield* client.dispatched
            const turn = (yield* client.updates).slice(from)
            return {
              states: pipe(
                Arr.filter(turn, (u) => u.sessionUpdate === "state_update"),
                Arr.map((u): string => u.state)
              ),
              said: pipe(
                Arr.filter(turn, (u) => u.sessionUpdate === "agent_message_chunk"),
                Arr.map((u): string => u.content.text),
                Arr.join("")
              ),
              users: Arr.filter(turn, (u) => u.sessionUpdate === "user_message").length
            }
          })

        const answered = yield* exchange("ASK_USER first", { action: "accept", content: { q1: "Plain promises" } })
        assert.deepStrictEqual(answered.states, ["running", "requires_action", "running", "idle"])
        assert.include(answered.said, "Asked; waiting for the answer.")
        assert.include(answered.said, "ANSWER answered: {\"Which library should we use?\":\"Plain promises\"}")
        // The message that carries the answer is lacp's own, not a prompt of the user.
        assert.strictEqual(answered.users, 1)

        const declined = yield* exchange("ASK_USER second", { action: "decline" })
        assert.deepStrictEqual(declined.states, ["running", "requires_action", "running", "idle"])
        assert.include(declined.said, "ANSWER dismissed")
        assert.deepStrictEqual(yield* client.agentNotifications, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  it.live(
    "ACP v1: the question tool is not offered to the model",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        const client = yield* serveOn(host)
        yield* client.request("initialize", initializeV1)
        const sessionId = (yield* client.request("session/new", { cwd: host.cwd, mcpServers: [] })).result
          .sessionId as string
        const prompted = yield* client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "ASK_USER please" }]
        })
        assert.deepStrictEqual(prompted.result, { stopReason: "end_turn" })
        const said = pipe(
          Arr.filter(yield* client.updates, (u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u): string => u.content.text),
          Arr.join("")
        )
        assert.include(said, "No question tool was offered.")
        assert.deepStrictEqual(yield* client.agentRequests, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // `session/delete` forgets the session in lacp and leaves Letta alone: after it, and after lacp and
  // the App Server restart, the session is not listed and none of its ids opens, while Letta still
  // has the conversation and every message of it.
  it.live(
    "ACP v2: a deleted session is forgotten by lacp across a restart, and Letta keeps its conversation",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const host = yield* makeHost()
        const agentId = yield* Effect.fromNullishOr(host.agent)
        const options = optionsOn(host)
        const NOT_FOUND = -32002
        const listed = (client: TestClient) =>
          client.request("session/list", {}).pipe(
            Effect.map((reply) => Arr.map(reply.result.sessions as Array<any>, (s) => s.sessionId as string))
          )
        /** A new session with one finished turn; its prompt is the stored message with the receipt's id. */
        const prompted = (client: TestClient, text: string) =>
          Effect.gen(function*() {
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            const receipt = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
            const messageId = receipt.result.messageId as string
            yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
            const from = pipe(
              yield* client.updates,
              Arr.findFirstIndex((u) => u.messageId === messageId),
              Option.getOrElse(() => 0)
            )
            yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
            const record = yield* fs.readFileString(
              host.path.join(host.home, ".letta", "lacp", "sessions", `session-${sessionId}.json`)
            ).pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ conversationId: Schema.String })))
              )
            )
            return { sessionId, messageId, conversationId: record.conversationId }
          })

        const first = yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          const init = yield* client.request("initialize", initializeHybrid)
          assert.deepStrictEqual(init.result.capabilities.session.delete, {})
          const kept = yield* prompted(client, "hello")
          const gone = yield* prompted(client, "hello again")
          const empty = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
          const before = yield* listed(client)
          assert.includeMembers(before, [kept.sessionId, gone.sessionId])

          assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: gone.sessionId })).result, {})
          // A session that never had a prompt has no conversation: there is nothing to list or hide.
          assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: empty })).result, {})
          assert.deepStrictEqual(
            yield* listed(client),
            Arr.filter(before, (id) => id !== gone.sessionId)
          )
          for (const sessionId of [gone.sessionId, gone.conversationId, empty]) {
            const resumed = yield* client.request("session/resume", { sessionId, cwd: host.cwd })
            assert.strictEqual(resumed.error?.code, NOT_FOUND, sessionId)
          }
          return { kept, gone, listed: yield* listed(client) }
        }).pipe(Effect.scoped)

        // A new lacp and a new App Server on the same home.
        yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          assert.deepStrictEqual(yield* listed(client), first.listed)
          assert.notInclude(first.listed, first.gone.sessionId)
          assert.notInclude(first.listed, first.gone.conversationId)
          for (const sessionId of [first.gone.sessionId, first.gone.conversationId]) {
            const resumed = yield* client.request("session/resume", {
              sessionId,
              cwd: host.cwd,
              replayFrom: { type: "start" }
            })
            assert.strictEqual(resumed.error?.code, NOT_FOUND, sessionId)
          }
          // Nothing of it was replayed, and the session next to it still opens with its history.
          assert.deepStrictEqual(messageIds(yield* client.updates), [])
          const resumed = yield* client.request("session/resume", {
            sessionId: first.kept.sessionId,
            cwd: host.cwd,
            replayFrom: { type: "start" }
          })
          assert.isUndefined(resumed.error)
          assert.include(Arr.map(messageIds(yield* client.updates), (m) => m.messageId), first.kept.messageId)
        }).pipe(Effect.scoped)

        // Letta itself, read without lacp's session layer: the conversation is there, listed for
        // its agent, not archived, and holds the prompt and its answer.
        yield* Effect.gen(function*() {
          const conn = yield* Layer.build(realLetta.pipe(
            Layer.provide(LacpConfig.layerTest(options.config)),
            Layer.provide(Host.layerTest(options.host))
          )).pipe(Effect.flatMap((context) => Context.get(context, LettaAppServer).connection))
          const conversationId = first.gone.conversationId
          const retrieved = yield* conn.call(
            (request_id) => ({ type: "conversation_retrieve", request_id, conversation_id: conversationId }),
            ConversationRetrieveResponse
          )
          assert.strictEqual(retrieved.conversation?.id, conversationId)
          assert.notStrictEqual(retrieved.conversation?.archived, true)
          const all = yield* conn.call(
            (request_id) => ({ type: "conversation_list", request_id, query: { agent_id: agentId, limit: 50 } }),
            ConversationListResponse
          )
          const inLetta = Arr.map(all.conversations, (c) => c.id)
          assert.include(inLetta, conversationId)
          assert.include(inLetta, first.kept.conversationId)
          const rows = yield* Effect.flatMap(rowsOf(conn, conversationId), decodeRows)
          const prompt = Arr.filter(rows, (row) => row.message_type === "user_message")
          assert.deepStrictEqual(Arr.map(prompt, (row) => row.otid), [first.gone.messageId])
          assert.isTrue(Arr.some(rows, (row) => row.message_type === "assistant_message"))
        }).pipe(Effect.scoped)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // Observed with Letta Code 0.34.98 on its local backend. Its App Server keeps a ledger of the
  // `client_message_id`s it accepted per conversation (for an hour, by its source): the id sent again
  // is acknowledged as a duplicate and starts nothing.
  it.live(
    "Letta Code stores client_message_id as otid and takes the same id once",
    () =>
      Effect.gen(function*() {
        const host = yield* makeHost()
        const agentId = yield* Effect.fromNullishOr(host.agent)
        const options = optionsOn(host)
        /** A connection to a new App Server on the host; its scope ends the server. */
        const connect = Layer.build(realLetta.pipe(
          Layer.provide(LacpConfig.layerTest(options.config)),
          Layer.provide(Host.layerTest(options.host))
        )).pipe(Effect.flatMap((context) => Context.get(context, LettaAppServer).connection))
        const stored = (conn: LettaConnection, conversationId: string) =>
          Effect.flatMap(rowsOf(conn, conversationId), decodeRows)
        const once = "11111111-2222-4333-8444-555555555555"
        const other = "aaaaaaaa-2222-4333-8444-555555555555"

        const start = (conn: LettaConnection, conversation: Option.Option<string>) =>
          conn.call(
            (request_id) => ({
              type: "runtime_start",
              request_id,
              agent_id: agentId,
              ...(Option.isSome(conversation)
                ? { conversation_id: conversation.value }
                : { create_conversation: { body: {} } }),
              cwd: host.cwd,
              client_info: { name: "lacp-e2e", title: "lacp e2e", version: "0.0.0" },
              recover_approvals: true,
              force_device_status: true,
              wait_for_replay: true
            }),
            RuntimeStartResponse,
            { timeout: "2 minutes" }
          ).pipe(Effect.flatMap((started) => Effect.fromNullishOr(started.runtime)))
        const submit = (conn: LettaConnection, runtime: RuntimeScope, text: string, client_message_id: string) =>
          conn.call(
            (request_id) => ({
              type: "input",
              request_id,
              runtime,
              payload: {
                kind: "create_message",
                messages: [{ role: "user", content: [{ type: "text", text }], client_message_id }],
                exclude_interactive_tools: true
              }
            }),
            InputReceipt,
            { timeout: "60 seconds" }
          )

        const before = yield* Effect.gen(function*() {
          const conn = yield* connect
          const frames = yield* conn.subscribe
          const runtime = yield* start(conn, Option.none())
          const input = (text: string, id: string) => submit(conn, runtime, text, id)
          const turnFinished = PubSub.take(frames).pipe(
            Effect.repeat({ until: (frame) => frame.header.type === "turn_finished" }),
            Effect.timeout("60 seconds")
          )

          const accepted = yield* input("hello", once)
          assert.isTrue(accepted.accepted)
          assert.isUndefined(accepted.duplicate_owner_live)
          yield* turnFinished

          // The same id again, after its turn ended: taken, marked a duplicate, and nothing runs.
          const again = yield* input("hello", once)
          assert.isTrue(again.accepted)
          assert.isUndefined(again.error)
          assert.strictEqual(again.duplicate_owner_live, false)

          // A new id runs the next turn. Had the duplicate started one, its messages would be stored before these.
          assert.isUndefined((yield* input("hello again", other)).duplicate_owner_live)
          yield* turnFinished
          const rows = yield* stored(conn, runtime.conversation_id)
          assert.deepStrictEqual(Arr.map(rows, (row) => row.message_type), [
            "user_message",
            "assistant_message",
            "user_message",
            "assistant_message"
          ])
          assert.deepStrictEqual(
            pipe(rows, Arr.filter((row) => row.message_type === "user_message"), Arr.map((row) => row.otid)),
            [once, other]
          )
          return { conversationId: runtime.conversation_id, rows }
        }).pipe(Effect.scoped)

        // A new App Server reads the same rows, ids included, and still knows the id it took.
        yield* Effect.gen(function*() {
          const conn = yield* connect
          assert.deepStrictEqual(yield* stored(conn, before.conversationId), before.rows)
          const runtime = yield* start(conn, Option.some(before.conversationId))
          const again = yield* submit(conn, runtime, "hello", once)
          assert.isTrue(again.accepted)
          assert.strictEqual(again.duplicate_owner_live, false)
          assert.deepStrictEqual(yield* stored(conn, before.conversationId), before.rows)
        }).pipe(Effect.scoped)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  it.live(
    "ACP v2: a prompt sent again with its idempotencyKey is stored once, also by a later lacp",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* makeHost()
        const key = "retry-me"
        const send = (client: TestClient, sessionId: string) =>
          client.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "hello" }],
            idempotencyKey: key
          })
        /** The user messages Letta has stored, as a replay of the session reads them. */
        const storedPrompts = (client: TestClient, sessionId: string) =>
          Effect.gen(function*() {
            yield* client.request("session/close", { sessionId })
            const from = (yield* client.updates).length
            const resumed = yield* client.request("session/resume", {
              sessionId,
              cwd: host.cwd,
              replayFrom: { type: "start" }
            })
            assert.isUndefined(resumed.error)
            return pipe(
              messageIds((yield* client.updates).slice(from)),
              Arr.filter((m) => m.kind === "user"),
              Arr.map((m) => m.messageId)
            )
          })
        /** What a retry must not cause: a second echo of the prompt, or a turn. */
        const turnsBegun = (client: TestClient) =>
          client.updates.pipe(
            Effect.map((all) =>
              Arr.filter(
                all,
                (u) =>
                  u.sessionUpdate === "user_message" || (u.sessionUpdate === "state_update" && u.state === "running")
              ).length
            )
          )

        const first = yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
          const receipt = yield* send(client, sessionId)
          const messageId = receipt.result.messageId as string
          assert.isString(messageId)
          // The same key while its turn may still be running, and after the turn ended.
          assert.deepStrictEqual((yield* send(client, sessionId)).result, { messageId })
          yield* client.update((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "pong")
          yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")
          assert.deepStrictEqual((yield* send(client, sessionId)).result, { messageId })
          assert.strictEqual(yield* turnsBegun(client), 2)
          assert.deepStrictEqual(yield* storedPrompts(client, sessionId), [messageId])
          return { sessionId, messageId }
        }).pipe(Effect.scoped)

        /** A new lacp and a new App Server on the same home, with the session resumed. */
        const later = Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const resumed = yield* client.request("session/resume", { sessionId: first.sessionId, cwd: host.cwd })
          assert.isUndefined(resumed.error)
          return client
        })

        // lacp's own record of the session knows the key.
        yield* Effect.gen(function*() {
          const client = yield* later
          assert.deepStrictEqual((yield* send(client, first.sessionId)).result, { messageId: first.messageId })
          assert.strictEqual(yield* turnsBegun(client), 0)
          assert.deepStrictEqual(yield* storedPrompts(client, first.sessionId), [first.messageId])
        }).pipe(Effect.scoped)

        // Without lacp's list of the session's keyed prompts, Letta Code's own record of the id answers:
        // a duplicate receipt, which lacp passes on as the retry it is instead of waiting for a turn.
        const file = path.join(host.home, ".letta", "lacp", "sessions", `session-${first.sessionId}.json`)
        const record = yield* fs.readFileString(file).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
          )
        )
        assert.deepStrictEqual(record["promptIds"], [first.messageId])
        const { promptIds: _promptIds, ...withoutPrompts } = record
        yield* fs.writeFileString(file, yield* encodeJson(withoutPrompts))
        yield* Effect.gen(function*() {
          const client = yield* later
          const retry = yield* send(client, first.sessionId).pipe(Effect.timeout("60 seconds"))
          assert.deepStrictEqual(retry.result, { messageId: first.messageId })
          assert.strictEqual(yield* turnsBegun(client), 0)
          // The session is not left in a turn: another prompt runs.
          const next = yield* client.request("session/prompt", {
            sessionId: first.sessionId,
            prompt: [{ type: "text", text: "hello" }]
          })
          yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === next.result.messageId)
          // The resume's state snapshot is an idle too: wait for the one after the prompt.
          const from = pipe(
            yield* client.updates,
            Arr.findFirstIndex((u) => u.messageId === next.result.messageId),
            Option.getOrElse(() => 0)
          )
          yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
          assert.deepStrictEqual(yield* storedPrompts(client, first.sessionId), [
            first.messageId,
            next.result.messageId
          ])
        }).pipe(Effect.scoped)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    180_000
  )

  // Observed with Letta Code 0.34.98 on its local backend, in the default `sliding_window` mode: the
  // `compaction` event and the `summary_message` arrive together, once the summary exists, and
  // `/compact` is a command with a start and an end. The frames are in fixtures/compaction-frames.json.
  it.live(
    "ACP v2: Letta's compactions are compaction updates inside their turns, and in the replay of a later resume",
    () =>
      Effect.gen(function*() {
        const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
        const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
        // A window a few long prompts fill: Letta Code compacts before the model request that would overflow it.
        yield* setContextWindow(letta, host.env, host.cwd, yield* Effect.fromNullishOr(host.agent), 40_000)
        const compactions = (updates: ReadonlyArray<any>) =>
          Arr.filter(updates, (u) => u.sessionUpdate === "compaction_update")
        const live = yield* Effect.gen(function*() {
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string

          /** Sends a prompt and returns its turn: the updates from its echo on, and those up to its `idle`. */
          const turn = (text: string) =>
            Effect.gen(function*() {
              const receipt = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
              const messageId = receipt.result.messageId as string
              yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
              const from = pipe(
                yield* client.updates,
                Arr.findFirstIndex((u) => u.messageId === messageId),
                Option.getOrElse(() => 0)
              )
              yield* client.update(isIdle, from)
              yield* client.dispatched
              const updates = (yield* client.updates).slice(from)
              return {
                all: updates,
                inTurn: Arr.take(updates, Option.getOrThrow(Arr.findFirstIndex(updates, isIdle)) + 1)
              }
            })
          const isIdle = (u: any) => u.sessionUpdate === "state_update" && u.state === "idle"

          // About 4,000 tokens a prompt.
          const long = `Remember this. ${Arr.join(Arr.makeBy(2000, (i) => `item-${i}`), " ")}`
          const turns: Array<Effect.Success<ReturnType<typeof turn>>> = []
          while (turns.length < 12 && !Arr.some(turns, (t) => compactions(t.all).length > 0)) {
            turns.push(yield* turn(long))
          }
          const automatic = Option.getOrThrow(Arr.findFirst(turns, (t) => compactions(t.all).length > 0))

          // Opened and completed under one id, with Letta's summary, before the turn's idle.
          const [opened, completed, ...more] = compactions(automatic.inTurn)
          assert.deepStrictEqual(compactions(automatic.all), compactions(automatic.inTurn))
          assert.deepStrictEqual(more, [])
          assert.deepStrictEqual(opened, {
            sessionUpdate: "compaction_update",
            compactionId: opened.compactionId,
            status: "in_progress"
          })
          assert.strictEqual(completed.compactionId, opened.compactionId)
          assert.strictEqual(completed.status, "completed")
          assert.strictEqual(completed.summary.length, 1)
          assert.isAbove(completed.summary[0].text.length, 0)
          // The model still answered in that turn, and its usage is the request's, of the 40,000 window.
          assert.isTrue(Arr.some(automatic.inTurn, (u) => u.sessionUpdate === "agent_message_chunk"))
          for (const usage of Arr.filter(automatic.inTurn, (u) => u.sessionUpdate === "usage_update")) {
            assert.strictEqual(usage.size, 40_000)
          }
          // That usage comes after the compaction, so the client's meter is not left at the old value (#33).
          const usageAt = Arr.findLastIndex(automatic.inTurn, (u) => u.sessionUpdate === "usage_update")
          const completedAt = Arr.findFirstIndex(automatic.inTurn, (u) => u === completed)
          assert.isAbove(Option.getOrThrow(usageAt), Option.getOrThrow(completedAt))

          // A manual `/compact`: in progress while the command runs, completed with its answer.
          const manual = yield* turn("/compact")
          const [started, ended, ...others] = compactions(manual.inTurn)
          assert.deepStrictEqual(others, [])
          assert.deepStrictEqual([started.status, ended.status], ["in_progress", "completed"])
          assert.strictEqual(ended.compactionId, started.compactionId)
          assert.notStrictEqual(started.compactionId, opened.compactionId)
          // The command's answer ("Compaction completed. …") stays the agent's message, and is not a summary.
          assert.isUndefined(ended.summary)
          const answer = Option.getOrThrow(
            Arr.findFirst(manual.inTurn, (u) => u.sessionUpdate === "agent_message_chunk")
          )
          assert.include(answer.content.text, "Compaction completed")
          // No usage follows a `/compact`: no model call does, and Letta sends no context size without one.
          // The meter keeps the value from before until the next turn (#33). If Letta starts sending one, this
          // fails, and lacp should pass it on.
          assert.deepStrictEqual(Arr.filter(manual.all, (u) => u.sessionUpdate === "usage_update"), [])
          return { sessionId, ids: [opened.compactionId as string, started.compactionId as string] }
        }).pipe(Effect.scoped)

        // A new lacp and a new App Server on the same home. The local backend's history is what is still
        // in context: the summary row of the latest compaction (the `/compact`), then the kept messages.
        const client = yield* serveOn(host)
        yield* client.request("initialize", initializeHybrid)
        const replayed = (from: number) =>
          client.updates.pipe(Effect.map((all) =>
            Arr.filter(
              all.slice(from),
              (u) => u.sessionUpdate !== "available_commands_update" && u.sessionUpdate !== "config_option_update"
            )
          ))
        const resume = { sessionId: live.sessionId, cwd: host.cwd, replayFrom: { type: "start" } }
        assert.isUndefined((yield* client.request("session/resume", resume)).error)
        const first = yield* replayed(0)
        const marker = Option.getOrThrow(Arr.findFirstIndex(first, (u) => u.sessionUpdate === "replay_complete"))
        // The stored compaction is the replay's first update: completed, with the stored summary, and not
        // a turn (the only state is the snapshot, idle).
        const [stored, ...others] = compactions(first)
        assert.deepStrictEqual(others, [])
        assert.strictEqual(first[0], stored)
        assert.strictEqual(stored.status, "completed")
        assert.match(stored.compactionId, /^compaction-./)
        assert.isAbove(stored.summary[0].text.length, 0)
        assert.deepStrictEqual(
          Arr.filter(first, (u) => u.sessionUpdate === "state_update"),
          [{ sessionUpdate: "state_update", state: "idle" }]
        )
        // Letta links the stored row to nothing it sent live: the replayed id is neither live id.
        assert.notInclude(live.ids, stored.compactionId)
        // The kept messages follow, then the marker, then (to T3 Code, as a finished tool call) the notice.
        assert.isTrue(Arr.some(first.slice(1, marker), (u) => u.sessionUpdate === "agent_message_chunk"))
        assert.strictEqual(first[marker + 1].sessionUpdate, "tool_call_update")
        assert.strictEqual(first[marker + 1].title, "Earlier messages are not shown")

        // Replayed again, into the open session, it is the same compaction.
        const from = (yield* client.updates).length
        assert.isUndefined((yield* client.request("session/resume", resume)).error)
        assert.deepStrictEqual(compactions(yield* replayed(from)), [stored])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    300_000
  )

  // `session/fork`, on Letta Code 0.34.98 with its local backend. Letta copies the conversation
  // (`conversation_fork`); lacp gives the copy a session id and a record of its own.
  describe("authentication status", () => {
    // No account, no login and nobody's API key: every credential here is made up, and a made-up
    // one is only ever sent to the refusing server on this machine.
    const FAKE_KEY = "sk-let-FAKE-lacp-e2e-not-a-real-key"
    const FAKE_AGENT = "agent-11111111-2222-4333-8444-555555555555"
    const KEY_ACCOUNT = { label: "Letta API key", description: "LETTA_API_KEY from the environment", active: true }
    const LOGIN_ACCOUNT = {
      label: "Letta login",
      description: "Stored by `letta setup` in ~/.letta/settings.json",
      active: true
    }

    /**
     * A fresh host with no Letta login. `LETTA_SKIP_KEYCHAIN_CHECK` keeps Letta Code (and lacp) off
     * the system keychain, which belongs to the real user and is not part of the throwaway home.
     */
    const makeAuthHost = (extra: Record<string, string> = {}) =>
      Effect.gen(function*() {
        const home = yield* tempDirectory("lacp-e2e-home-")
        const cwd = yield* tempDirectory("lacp-e2e-project-")
        const env = {
          PATH: yield* Config.String("PATH").pipe(Config.withDefault("")),
          HOME: home,
          DISABLE_AUTOUPDATER: "1",
          LETTA_CODE_TELEM: "0",
          DO_NOT_TRACK: "1",
          LETTA_SKIP_KEYCHAIN_CHECK: "1",
          ...extra
        }
        return { home, cwd, env }
      })

    const serveAuth = (
      host: Effect.Success<ReturnType<typeof makeAuthHost>>,
      config: Partial<LacpConfigShape>
    ) =>
      startWith(realLetta, {
        config: {
          agentId: Option.some(FAKE_AGENT),
          lettaPath: Option.fromUndefinedOr(letta),
          lettaRuntime: "node",
          ...config
        },
        host: { cwd: host.cwd, home: host.home, env: host.env, execPath: process.execPath, platform: process.platform }
      })

    const statusUpdates = (client: TestClient) =>
      Effect.map(
        client.agentNotifications,
        (all) => pipe(all, Arr.filter((m) => m.method === "auth/status_update"), Arr.map((m) => m.params))
      )

    it.live(
      "needs no login on the local backend, and a session changes nothing about that",
      () =>
        Effect.gen(function*() {
          const { client, cwd } = yield* startReal()
          const init = yield* client.request("initialize", initializeHybrid)
          assert.deepStrictEqual(init.result.capabilities.auth, { status: {} })
          assert.deepStrictEqual((yield* client.request("auth/status")).result, { state: "not_required" })
          assert.isDefined((yield* client.request("session/new", { cwd })).result.sessionId)
          assert.deepStrictEqual((yield* client.request("auth/status")).result, { state: "not_required" })
          assert.deepStrictEqual(yield* statusUpdates(client), [])
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    it.live(
      "auth host: the App Server says which backend the host's Letta Code settings chose",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // Nothing saved: Letta Code defaults to Letta Cloud, and there is no login for it.
          const cloud = yield* serveAuth(yield* makeAuthHost(), { auth: "host" })
          yield* cloud.request("initialize", initializeHybrid)
          assert.deepStrictEqual((yield* cloud.request("auth/status")).result, { state: "unauthenticated" })

          // The local backend saved as the host's choice, as `letta setup` saves it.
          const host = yield* makeAuthHost()
          yield* fs.makeDirectory(path.join(host.home, ".letta"), { recursive: true })
          yield* fs.writeFileString(
            path.join(host.home, ".letta", "settings.json"),
            yield* encodeJson({ preferredBackendMode: "local" })
          )
          const local = yield* serveAuth(host, { auth: "host" })
          yield* local.request("initialize", initializeHybrid)
          assert.deepStrictEqual((yield* local.request("auth/status")).result, { state: "not_required" })
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    it.live(
      "Letta Cloud without a login is unauthenticated, and a sign-in made meanwhile is picked up and used",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const refusing = yield* serveFixture(refusingLetta)
          // No LETTA_BASE_URL: this is Letta Cloud with no credential at all, which Letta Code refuses
          // itself before it sends anything.
          const host = yield* makeAuthHost()
          const client = yield* serveAuth(host, { auth: "cloud-oauth" })
          const init = yield* client.request("initialize", {
            ...initializeHybrid,
            capabilities: { auth: { terminal: {} } }
          })
          assert.strictEqual(init.result.authMethods[0].methodId, "letta-setup")
          assert.deepStrictEqual((yield* client.request("auth/status")).result, { state: "unauthenticated" })

          const missing = yield* client.request("session/new", { cwd: host.cwd })
          assert.strictEqual(missing.error?.code, -32000)
          assert.include(missing.error?.message, "Missing LETTA_API_KEY")
          assert.deepStrictEqual(yield* statusUpdates(client), [])

          // A running App Server keeps the login it started with: the same request fails the same way
          // after a credential appears, unless lacp starts Letta Code again. The credential stands in
          // for a login: a made-up key, with the server it is for in the same file.
          yield* fs.makeDirectory(path.join(host.home, ".letta"), { recursive: true })
          yield* fs.writeFileString(
            path.join(host.home, ".letta", "settings.json"),
            yield* encodeJson({ env: { LETTA_API_KEY: FAKE_KEY, LETTA_BASE_URL: refusing } })
          )
          const refused = yield* client.request("session/new", { cwd: host.cwd })
          assert.strictEqual(refused.error?.code, -32000)
          // The new App Server read the file: the request reached the server the file names, which refused the key.
          assert.include(refused.error?.message, "refused by the lacp test server")
          assert.deepStrictEqual(yield* statusUpdates(client), [
            { state: "authenticated", accounts: [LOGIN_ACCOUNT] },
            { state: "unauthenticated", accounts: [LOGIN_ACCOUNT] }
          ])
          assert.deepStrictEqual((yield* client.request("auth/status")).result, {
            state: "unauthenticated",
            accounts: [LOGIN_ACCOUNT]
          })

          // Asked to sign out, lacp refuses, and the file is as it was.
          assert.strictEqual((yield* client.request("auth/logout", {})).error?.code, -32603)
          assert.include(yield* fs.readFileString(path.join(host.home, ".letta", "settings.json")), FAKE_KEY)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    it.live(
      "an API key from the environment: configured, refused by the server, and never in a frame or a log line",
      () =>
        Effect.gen(function*() {
          const refusing = yield* serveFixture(refusingLetta)
          const lines: Array<string> = []
          const frames: Array<unknown> = []
          const logged = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))])
          const apiKey = Option.some(Redacted.make(FAKE_KEY))

          yield* Effect.gen(function*() {
            const host = yield* makeAuthHost({ LETTA_BASE_URL: refusing })
            const client = yield* serveAuth(host, { auth: "api-key", apiKey })
            const call = (method: string, params?: unknown) =>
              Effect.tap(client.request(method, params), (reply) => Effect.sync(() => void frames.push(reply)))
            const init = yield* call("initialize", initializeHybrid)
            assert.deepStrictEqual(init.result.authMethods, [])
            assert.deepStrictEqual((yield* call("auth/status")).result, {
              state: "authenticated",
              accounts: [KEY_ACCOUNT]
            })
            const refused = yield* call("session/new", { cwd: host.cwd })
            assert.strictEqual(refused.error?.code, -32000)
            assert.include(refused.error?.message, "401")
            assert.deepStrictEqual(yield* statusUpdates(client), [{
              state: "unauthenticated",
              accounts: [KEY_ACCOUNT]
            }])
            yield* call("session/list", {})
            frames.push(...(yield* client.agentNotifications))

            // A server that cannot be reached says nothing about the key: no `-32000`, and no update.
            const unreachable = yield* makeAuthHost({ LETTA_BASE_URL: "http://127.0.0.1:9" })
            const offline = yield* serveAuth(unreachable, { auth: "api-key", apiKey })
            yield* offline.request("initialize", initializeHybrid)
            yield* offline.request("auth/status")
            const failed = yield* offline.request("session/new", { cwd: unreachable.cwd })
            assert.strictEqual(failed.error?.code, -32603)
            assert.deepStrictEqual(yield* statusUpdates(offline), [])
            assert.strictEqual((yield* offline.request("auth/status")).result.state, "authenticated")
            frames.push(failed)

            // The same server with no key at all: only that server knows whether it wants one.
            const keyless = yield* serveAuth(unreachable, { auth: "cloud-oauth" })
            yield* keyless.request("initialize", initializeHybrid)
            assert.deepStrictEqual((yield* keyless.request("auth/status")).result, { state: "unknown" })
          }).pipe(Effect.provide(logged), Effect.provideService(References.MinimumLogLevel, "All"))

          const all = `${yield* encodeJson(frames)}\n${Arr.join(lines, "\n")}`
          // The check reads what it claims to: lacp's log, Letta Code's own output, and every frame to and from it.
          assert.include(all, "Starting Letta Code App Server")
          assert.include(all, "[letta]")
          assert.include(all, "letta ->")
          assert.include(all, "letta <-")
          assert.include(all, "auth/status_update")
          assert.isFalse(Str.includes(all, FAKE_KEY))
          assert.isFalse(Str.includes(all, "sk-let-"))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )
  })

  describe("session/fork", () => {
    const record = (host: E2eHost, sessionId: string) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        return yield* fs.readFileString(
          host.path.join(host.home, ".letta", "lacp", "sessions", `session-${sessionId}.json`)
        ).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
            conversationId: Schema.String,
            parentSessionId: Schema.optional(Schema.String)
          }))))
        )
      })

    /** Conversations' stored rows, oldest first, read from Letta without lacp's session layer. */
    const storedRows = (host: E2eHost, conversationIds: ReadonlyArray<string>) =>
      Effect.gen(function*() {
        const options = optionsOn(host)
        const conn = yield* Layer.build(realLetta.pipe(
          Layer.provide(LacpConfig.layerTest(options.config)),
          Layer.provide(Host.layerTest(options.host))
        )).pipe(Effect.flatMap((context) => Context.get(context, LettaAppServer).connection))
        return yield* Effect.forEach(conversationIds, (conversationId) => rowsOf(conn, conversationId))
      }).pipe(Effect.scoped)

    /** One prompt and its whole turn. Returns the id of the prompt's message. */
    const turn = (client: TestClient, sessionId: string, text: string) =>
      Effect.gen(function*() {
        const receipt = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
        assert.isUndefined(receipt.error)
        const messageId = receipt.result.messageId as string
        yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId)
        const from = pipe(
          yield* client.updates,
          Arr.findFirstIndex((u) => u.messageId === messageId),
          Option.getOrElse(() => 0)
        )
        yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", from)
        return messageId
      })

    const replay = (client: TestClient, host: E2eHost, sessionId: string) =>
      Effect.gen(function*() {
        const from = (yield* client.updates).length
        const resumed = yield* client.request("session/resume", {
          sessionId,
          cwd: host.cwd,
          replayFrom: { type: "start" }
        })
        assert.isUndefined(resumed.error)
        return (yield* client.updates).slice(from)
      })

    const listed = (client: TestClient) =>
      client.request("session/list", {}).pipe(
        Effect.map((reply) => Arr.map(reply.result.sessions as Array<any>, (s) => s.sessionId as string))
      )

    /** The prompts a replay rebuilt, by message id, in order. */
    const userIds = (updates: ReadonlyArray<any>) =>
      pipe(messageIds(updates), Arr.filter((m) => m.kind === "user"), Arr.map((m) => m.messageId))

    it.live(
      "ACP v2: prompting a fork leaves the source's stored rows unchanged, and the fork resumes in a later lacp",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost()

          // A source with one finished turn, made by one lacp and left closed.
          const source = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            const init = yield* client.request("initialize", initializeHybrid)
            assert.deepStrictEqual(init.result.capabilities.session.fork, {})
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            const messageId = yield* turn(client, sessionId, "hello")
            return { sessionId, messageId, conversationId: (yield* record(host, sessionId)).conversationId }
          }).pipe(Effect.scoped)
          const [before] = yield* storedRows(host, [source.conversationId])
          assert.isAbove(before?.length ?? 0, 1)

          const child = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            // Open, as in a client that forks the thread it shows.
            assert.isUndefined(
              (yield* client.request("session/resume", { sessionId: source.sessionId, cwd: host.cwd })).error
            )
            const from = (yield* client.updates).length
            // T3 Code's request: the alpha.3 shape.
            const forked = yield* client.request("session/fork", {
              sessionId: source.sessionId,
              cwd: host.cwd,
              mcpServers: [],
              additionalDirectories: []
            })
            assert.isUndefined(forked.error)
            const sessionId = forked.result.sessionId as string
            assert.match(sessionId, /^lacp-/)
            assert.notStrictEqual(sessionId, source.sessionId)
            assert.isArray(forked.result.configOptions)
            // The response carries no history, and no replay was sent for it.
            assert.deepStrictEqual(messageIds((yield* client.updates).slice(from)), [])
            const stored = yield* record(host, sessionId)
            assert.notStrictEqual(stored.conversationId, source.conversationId)
            assert.strictEqual(stored.parentSessionId, source.sessionId)

            // No resume: the fork takes prompts straight away, as T3 Code sends them.
            const prompts = [yield* turn(client, sessionId, "hello"), yield* turn(client, sessionId, "hello")]
            assert.includeMembers(yield* listed(client), [sessionId, source.sessionId])
            // Zed's flow: the open fork is resumed with a replay, and holds the source's turn first.
            const replayed = userIds(yield* replay(client, host, sessionId))
            assert.deepStrictEqual(replayed, [source.messageId, ...prompts])
            // The source replays as it was.
            assert.deepStrictEqual(userIds(yield* replay(client, host, source.sessionId)), [source.messageId])
            return { sessionId, prompts, conversationId: stored.conversationId }
          }).pipe(Effect.scoped)

          // Letta itself: the source's rows are the rows it had before the fork, to the byte.
          const [after, copy] = yield* storedRows(host, [source.conversationId, child.conversationId])
          assert.deepStrictEqual(after, before)
          // The copy has rows of its own: new ids, the source's prompt under the same `otid`.
          const rows = yield* decodeRows(copy)
          assert.deepStrictEqual(
            pipe(rows, Arr.filter((row) => Predicate.isString(row.otid)), Arr.map((row) => row.otid)),
            [source.messageId, ...child.prompts]
          )
          assert.isTrue(Arr.every(copy ?? [], (row) => row.conversation_id === child.conversationId))

          // A later lacp, and a new App Server: the fork is listed and resumes under its own id.
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            assert.includeMembers(yield* listed(client), [child.sessionId, source.sessionId])
            assert.deepStrictEqual(
              userIds(yield* replay(client, host, child.sessionId)),
              [source.messageId, ...child.prompts]
            )
            const next = yield* turn(client, child.sessionId, "hello")
            // A fork of the fork, and a delete of the fork: each is a session like any other.
            const grandchild = (yield* client.request("session/fork", { sessionId: child.sessionId, cwd: host.cwd }))
              .result.sessionId as string
            assert.deepStrictEqual(
              userIds(yield* replay(client, host, grandchild)),
              [source.messageId, ...child.prompts, next]
            )
            assert.strictEqual((yield* record(host, grandchild)).parentSessionId, child.sessionId)
            assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: child.sessionId })).result, {})
            const left = yield* listed(client)
            assert.notInclude(left, child.sessionId)
            assert.includeMembers(left, [grandchild, source.sessionId])
            assert.strictEqual(
              (yield* client.request("session/fork", { sessionId: child.sessionId, cwd: host.cwd })).error?.code,
              -32002
            )
          }).pipe(Effect.scoped)
          const [untouched] = yield* storedRows(host, [source.conversationId])
          assert.deepStrictEqual(untouched, before)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      300_000
    )

    it.live(
      "ACP v2: a fork made while the source waits for an approval inherits no approval, and replays sensibly",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost()
          const ids = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            // The source's approval stays open for the whole test.
            yield* client.setPermissionPolicy(unanswered)
            yield* client.request("initialize", initializeHybrid)
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            const asked = yield* client.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: "please inspect $TRANSCRIPT_PATH" }]
            })
            yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action")

            const forked = yield* client.request("session/fork", { sessionId, cwd: host.cwd })
            assert.isUndefined(forked.error)
            const childId = forked.result.sessionId as string
            // The fork waits for nothing. Its copy of the call is in its history, with no request behind it.
            const first = yield* replay(client, host, childId)
            assert.deepStrictEqual(
              pipe(first, Arr.filter((u) => u.sessionUpdate === "state_update"), Arr.map((u) => u.state)),
              ["idle"]
            )
            assert.deepStrictEqual(userIds(first), [asked.result.messageId])
            // Letta stored no result for the copied call: it is replayed as interrupted, never as completed.
            const copied = Arr.filter(first, (u) => u.sessionUpdate === "tool_call_update")
            assert.deepStrictEqual(Arr.map(copied, (u) => u.status), ["pending", "cancelled"])
            assert.deepStrictEqual(Arr.map(copied[1].content, (c: any) => c.content.text), [NO_STORED_RESULT])

            const prompt = yield* turn(client, childId, "hello")
            // One request in all: the source's, still open. The fork raised none and answered none.
            const requests = yield* client.agentRequests
            assert.deepStrictEqual(Arr.map(requests, (m) => m.params.sessionId), [sessionId])
            assert.deepStrictEqual(yield* client.agentNotifications, [])

            // Letta closed the fork's copy of the call itself, with its own note as the result, and
            // put its environment reminder before the prompt. A replay shows the failed call and the
            // two prompts: the reminder is not a message of the user's.
            const second = yield* replay(client, host, childId)
            assert.deepStrictEqual(userIds(second), [asked.result.messageId, prompt])
            const closed = Arr.findFirst(second, (u) => u.sessionUpdate === "tool_call_update" && u.status === "failed")
            assert.isTrue(Option.isSome(closed))
            assert.match(
              Option.getOrThrow(closed).content[0].content.text,
              /automatically closed this stale pending tool call/
            )
            assert.isFalse(
              Arr.some(second, (u) => u.sessionUpdate === "user_message_chunk" && u.content.text.includes("<system-"))
            )
            return { childId, prompt, child: (yield* record(host, childId)).conversationId }
          }).pipe(Effect.scoped)

          // What Letta stored for the fork's first prompt: the tool return it wrote for the dangling
          // call, one more user row (its environment reminder, under an `otid` of Letta's), then the prompt.
          const [rows] = yield* storedRows(host, [ids.child])
          const kinds = Arr.map(rows ?? [], (row) => row.message_type as string)
          assert.deepStrictEqual(kinds, [
            "user_message",
            "approval_request_message",
            "tool_return_message",
            "user_message",
            "user_message",
            "assistant_message"
          ])
          assert.include(rows?.[3].content[0].text, "<system-reminder>")
          assert.notStrictEqual(rows?.[3].otid, ids.prompt)
          assert.strictEqual(rows?.[4].otid, ids.prompt)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      300_000
    )

    // The deterministic backend answers too fast to fork during a turn; the scripted model can be slow.
    it.live(
      "ACP v2: a fork made during a running turn does not wait for it, and holds what Letta had stored",
      () =>
        Effect.gen(function*() {
          const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
          const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
          const said = (updates: ReadonlyArray<any>) =>
            pipe(
              Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk"),
              Arr.map((u): string => u.content.text)
            )
          const ids = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            const one = yield* turn(client, sessionId, "THINK_ALOUD one")
            const slow = (yield* client.request("session/prompt", {
              sessionId,
              prompt: [{ type: "text", text: "SLOW_ANSWER two" }]
            })).result.messageId as string
            yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === slow)
            const from = pipe(
              yield* client.updates,
              Arr.findFirstIndex((u) => u.messageId === slow),
              Option.getOrElse(() => 0)
            )

            const forked = yield* client.request("session/fork", { sessionId, cwd: host.cwd })
            assert.isUndefined(forked.error)
            const childId = forked.result.sessionId as string
            // The copy has the running turn's prompt and none of its answer, and the fork is idle.
            const first = yield* replay(client, host, childId)
            assert.deepStrictEqual(userIds(first), [one, slow])
            assert.deepStrictEqual(said(first), ["Thought about it."])
            assert.deepStrictEqual(
              pipe(first, Arr.filter((u) => u.sessionUpdate === "state_update"), Arr.map((u) => u.state)),
              ["idle"]
            )
            // The source's turn was still running when the fork was answered and replayed.
            const sinceSlow = (yield* client.updates).slice(from)
            assert.notInclude(said(sinceSlow), "Slow answer.")
            assert.isFalse(Arr.some(sinceSlow, (u) => u.sessionUpdate === "state_update" && u.stopReason !== undefined))

            // The fork's own turn runs while the source's does.
            const mark = (yield* client.updates).length
            const next = (yield* client.request("session/prompt", {
              sessionId: childId,
              prompt: [{ type: "text", text: "THINK_ALOUD child" }]
            })).result.messageId as string
            yield* client.update((u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "Slow answer.")
            yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", mark)
            yield* client.update(
              (u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "Thought about it.",
              mark
            )
            yield* Effect.sleep("1 second")

            // Each kept its own end: the source's answer is not in the fork, and the fork's prompt is not in the source.
            const child = yield* replay(client, host, childId)
            assert.deepStrictEqual(userIds(child), [one, slow, next])
            assert.deepStrictEqual(said(child), ["Thought about it.", "Thought about it."])
            const source = yield* replay(client, host, sessionId)
            assert.deepStrictEqual(userIds(source), [one, slow])
            assert.deepStrictEqual(said(source), ["Thought about it.", "Slow answer."])
            return {
              prompts: [one, slow, next],
              source: (yield* record(host, sessionId)).conversationId,
              child: (yield* record(host, childId)).conversationId
            }
          }).pipe(Effect.scoped)
          const [source, child] = yield* Effect.forEach(
            yield* storedRows(host, [ids.source, ids.child]),
            (rows) => Effect.map(decodeRows(rows), Arr.flatMap((row) => Predicate.isString(row.otid) ? [row.otid] : []))
          )
          assert.deepStrictEqual(source, Arr.take(ids.prompts, 2))
          assert.deepStrictEqual(child, ids.prompts)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      300_000
    )
  })

  // #21: what `additionalDirectories` does on a real Letta Code. The scripted model reports what it was
  // told (`QUOTE_CONTEXT`) and uses Letta's own tools on a file in the second root (`CALL_TOOL`).
  describe("additional directories", () => {
    /** One prompt and its whole turn. Returns what the agent said, and the permission requests of the turn. */
    const turn = (client: TestClient, sessionId: string, text: string) =>
      Effect.gen(function*() {
        const from = (yield* client.updates).length
        const asked = (yield* client.agentRequests).length
        const receipt = yield* client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
        assert.isUndefined(receipt.error)
        const messageId = receipt.result.messageId as string
        yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId, from)
        // Letta may still report the end of earlier work: the turn's updates begin at its own prompt.
        const began = pipe(
          yield* client.updates,
          Arr.findFirstIndex((u) => u.sessionUpdate === "user_message" && u.messageId === messageId),
          Option.getOrThrow
        )
        yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", began)
        return {
          said: pipe(
            (yield* client.updates).slice(began),
            Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
            Arr.map((u): string => u.content.text),
            Arr.join("")
          ),
          permissions: Arr.map((yield* client.agentRequests).slice(asked), (request) => request.params.title as string)
        }
      })

    const callTool = (name: string, args: Record<string, unknown>) =>
      Effect.map(encodeJson({ name, args }), (call) => `CALL_TOOL ${call}`)

    it.live(
      "ACP v2: the agent is told a session's second root once, works in it, and is asked exactly as without it",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
          const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
          const other = yield* fs.realPath(yield* tempDirectory("lacp-e2e-other-"))
          const listedLine = `- ${other}`
          const inOther = (name: string) => host.path.join(other, name)
          yield* fs.writeFileString(inOther("notes.txt"), "SECOND-ROOT-NOTES")

          const sessionId = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            const init = yield* client.request("initialize", initializeHybrid)
            assert.deepStrictEqual(init.result.capabilities.session.additionalDirectories, {})

            // Without the root, nothing tells the agent the directory exists: Letta names the working directory only.
            const bare = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            assert.strictEqual((yield* turn(client, bare, `QUOTE_CONTEXT ${other}`)).said, "NOT_IN_CONTEXT")
            assert.include((yield* turn(client, bare, "QUOTE_CONTEXT Current working directory")).said, host.cwd)
            // Letta's tools reach it all the same, asking as they ask anywhere (standard mode): the
            // root grants nothing that was missing.
            const before = yield* turn(
              client,
              bare,
              yield* callTool("Write", { file_path: inOther("bare.txt"), content: "from the bare session" })
            )
            assert.strictEqual(before.permissions.length, 1)
            assert.strictEqual(yield* fs.readFileString(inOther("bare.txt")), "from the bare session")

            // With it: the agent's first request names the root, in lacp's reminder.
            const rooted = (yield* client.request("session/new", { cwd: host.cwd, additionalDirectories: [other] }))
              .result.sessionId as string
            const told = yield* turn(client, rooted, `QUOTE_CONTEXT ${listedLine}`)
            assert.deepStrictEqual(Str.split(told.said, "\n"), [listedLine])
            assert.include(
              (yield* turn(client, rooted, "QUOTE_CONTEXT grants no permission")).said,
              "every tool call is approved as it was before"
            )
            // It reads and writes there with Letta's own tools. A read is not asked about, a write is:
            // the same as in the session without the root.
            const read = yield* turn(client, rooted, yield* callTool("Read", { file_path: inOther("notes.txt") }))
            assert.include(read.said, "SECOND-ROOT-NOTES")
            assert.deepStrictEqual(read.permissions, [])
            const written = yield* turn(
              client,
              rooted,
              yield* callTool("Write", { file_path: inOther("rooted.txt"), content: "from the rooted session" })
            )
            assert.strictEqual(written.permissions.length, 1)
            assert.strictEqual(yield* fs.readFileString(inOther("rooted.txt")), "from the rooted session")
            // Told once: after four more prompts the conversation still names the root in one line.
            assert.deepStrictEqual(Str.split((yield* turn(client, rooted, `QUOTE_CONTEXT ${listedLine}`)).said, "\n"), [
              listedLine
            ])
            // The bare session's conversation was told nothing meanwhile.
            assert.strictEqual((yield* turn(client, bare, `QUOTE_CONTEXT ${listedLine}`)).said, "NOT_IN_CONTEXT")

            // Listed with its roots; a replay shows the user's prompts and none of the reminder.
            const sessions = (yield* client.request("session/list", {})).result.sessions as Array<any>
            const rootsOf = (id: string) =>
              Arr.findFirst(sessions, (s) => s.sessionId === id).pipe(Option.getOrThrow).additionalDirectories
            assert.deepStrictEqual(rootsOf(rooted), [other])
            assert.isUndefined(rootsOf(bare))
            yield* client.request("session/close", { sessionId: rooted })
            const from = (yield* client.updates).length
            const resumed = yield* client.request("session/resume", {
              sessionId: rooted,
              cwd: host.cwd,
              additionalDirectories: [other],
              replayFrom: { type: "start" }
            })
            assert.isUndefined(resumed.error)
            const replayed = pipe(
              (yield* client.updates).slice(from),
              Arr.filter((u) => u.sessionUpdate === "user_message_chunk"),
              Arr.map((u): string => u.content.text)
            )
            assert.strictEqual(replayed[0], `QUOTE_CONTEXT ${listedLine}`)
            assert.isFalse(Arr.some(replayed, Str.includes("system-reminder")))
            return rooted
          }).pipe(Effect.scoped)

          // A later lacp and App Server: the conversation was told already, so the same root is not told again,
          // and a resume without it withdraws it.
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          yield* client.request("session/resume", { sessionId, cwd: host.cwd, additionalDirectories: [other] })
          assert.deepStrictEqual(
            Str.split((yield* turn(client, sessionId, `QUOTE_CONTEXT ${listedLine}`)).said, "\n"),
            [
              listedLine
            ]
          )
          yield* client.request("session/close", { sessionId })
          yield* client.request("session/resume", { sessionId, cwd: host.cwd })
          assert.include(
            (yield* turn(client, sessionId, "QUOTE_CONTEXT now only the current working directory")).said,
            "no longer part of it"
          )
          const listedAfter = (yield* client.request("session/list", {})).result.sessions as Array<any>
          assert.isUndefined(
            Arr.findFirst(listedAfter, (s) => s.sessionId === sessionId).pipe(Option.getOrThrow).additionalDirectories
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      300_000
    )
  })

  // #20: audio has no path to a model in Letta Code 0.34.98. Its App Server takes an audio part in
  // `create_message` and drops it: the model request and the stored message keep the text only, and no
  // error or notice follows (seen with three shapes of the part, on the local backend with this scripted
  // model). So lacp rejects the prompt itself, and nothing of it is sent, stored or replayed.
  describe("prompt content", () => {
    /** One prompt and its whole turn. Returns what the agent said. */
    const turn = (client: TestClient, sessionId: string, prompt: string | ReadonlyArray<unknown>) =>
      Effect.gen(function*() {
        const from = (yield* client.updates).length
        const receipt = yield* client.request("session/prompt", {
          sessionId,
          prompt: Predicate.isString(prompt) ? [{ type: "text", text: prompt }] : prompt
        })
        assert.isUndefined(receipt.error)
        const messageId = receipt.result.messageId as string
        yield* client.update((u) => u.sessionUpdate === "user_message" && u.messageId === messageId, from)
        const began = pipe(
          yield* client.updates,
          Arr.findFirstIndex((u) => u.sessionUpdate === "user_message" && u.messageId === messageId),
          Option.getOrThrow
        )
        yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle", began)
        return pipe(
          (yield* client.updates).slice(began),
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u): string => u.content.text),
          Arr.join("")
        )
      })
    /** The content parts of the prompt's message as the model endpoint received them. */
    const received = (said: string) =>
      Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)))(
        Str.replace(said, "INPUT_PARTS ", "")
      )
    const allText = (parts: ReadonlyArray<unknown>) => Arr.every(parts, (part) => part === "text")

    it.live(
      "ACP v2: a prompt with audio is rejected, and neither the model, the history nor a replay has any of it",
      () =>
        Effect.gen(function*() {
          const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
          const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
          const media = wav(120)
          const sessionId = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            const init = yield* client.request("initialize", initializeHybrid)
            assert.deepStrictEqual(init.result.capabilities.session.prompt, { image: {}, embeddedContext: {} })
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            assert.isTrue(allText(yield* received(yield* turn(client, sessionId, "DESCRIBE_INPUT before"))))

            const from = (yield* client.updates).length
            const rejected = yield* client.request("session/prompt", {
              sessionId,
              prompt: [
                { type: "text", text: "DESCRIBE_INPUT heard" },
                { type: "audio", data: media, mimeType: "audio/wav" }
              ]
            })
            assert.strictEqual(rejected.error?.code, -32602)
            assert.deepStrictEqual(rejected.error?.data, { contentType: "audio" })
            assert.isFalse(Str.includes(yield* encodeJson(rejected), Str.slice(media, 0, 16)))
            // No turn began for it (the end of the turn before may still be reported).
            assert.deepStrictEqual(
              Arr.filter(
                (yield* client.updates).slice(from),
                (u) => !(u.sessionUpdate === "state_update" && u.state === "idle")
              ),
              []
            )

            // The session carries on, and the model's next request has nothing of the rejected prompt.
            assert.isTrue(allText(yield* received(yield* turn(client, sessionId, "DESCRIBE_INPUT after"))))
            assert.strictEqual(yield* turn(client, sessionId, "QUOTE_CONTEXT heard"), "NOT_IN_CONTEXT")
            return sessionId
          }).pipe(Effect.scoped)

          // A later lacp replays the three prompts that ran, and no audio or mention of it.
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const from = (yield* client.updates).length
          const resumed = yield* client.request("session/resume", {
            sessionId,
            cwd: host.cwd,
            replayFrom: { type: "start" }
          })
          assert.isUndefined(resumed.error)
          const replayed = (yield* client.updates).slice(from)
          assert.deepStrictEqual(
            pipe(
              replayed,
              Arr.filter((u) => u.sessionUpdate === "user_message_chunk"),
              Arr.map((u): string => u.content.text)
            ),
            ["DESCRIBE_INPUT before", "DESCRIBE_INPUT after", "QUOTE_CONTEXT heard"]
          )
          const wire = yield* encodeJson(replayed)
          assert.isFalse(Str.includes(wire, "audio"))
          assert.isFalse(Str.includes(wire, Str.slice(media, 0, 16)))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    // #35: Letta Code 0.34.98 decides per model request whether an image goes out. Its local backend sends
    // the image when the model's own entry lists image input (for LM Studio: `type: "vlm"` or a "vision"
    // capability at `/api/v0/models`), and otherwise puts the text "(image omitted: model does not support
    // images)" in its place. The stored message keeps the image either way. Nothing lacp can read says
    // which kind a model is, so lacp sends the image on and warns nobody.
    it.live(
      "ACP v2: an image reaches a model that takes images, and a model that takes none is told it was omitted",
      () =>
        Effect.gen(function*() {
          const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
          const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
          const picture = [
            { type: "text", text: "DESCRIBE_INPUT picture" },
            { type: "image", data: png, mimeType: "image/png" }
          ]
          const omitted = "(image omitted: model does not support images)"
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            const init = yield* client.request("initialize", initializeHybrid)
            assert.deepStrictEqual(init.result.capabilities.session.prompt, { image: {}, embeddedContext: {} })
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            const select = (value: string) =>
              client.request("session/set_config_option", { sessionId, configId: "model", type: "id", value }).pipe(
                Effect.map((reply) => assert.isUndefined(reply.error))
              )

            // The session's model takes text only: the prompt is accepted, the turn runs, and the request
            // holds a note in place of the image.
            assert.isTrue(allText(yield* received(yield* turn(client, sessionId, picture))))
            assert.include(yield* turn(client, sessionId, "QUOTE_CONTEXT image omitted"), omitted)

            // After a change to a model that takes images, the same prompt arrives with its image...
            yield* select("lmstudio/mock-vision-model")
            assert.deepStrictEqual((yield* received(yield* turn(client, sessionId, picture))).at(-1), {
              type: "image_url",
              image_url: { url: `data:image/png;base64,<${png.length} chars>` }
            })
            // ...and so does the image of the earlier prompt: no note is left in the request.
            assert.strictEqual(yield* turn(client, sessionId, "QUOTE_CONTEXT image omitted"), "NOT_IN_CONTEXT")

            // Back on the text-only model the images are left out again.
            yield* select("lmstudio/mock-model")
            assert.isTrue(allText(yield* received(yield* turn(client, sessionId, picture))))
            assert.include(yield* turn(client, sessionId, "QUOTE_CONTEXT image omitted"), omitted)
          }).pipe(Effect.scoped)

          // What Letta Code tells a client about the two models is the same but for their names: no key
          // names an input type. If this fails, Letta Code has started to report one: look at #35 again.
          const options = optionsOn(host)
          const conn = yield* Layer.build(realLetta.pipe(
            Layer.provide(LacpConfig.layerTest(options.config)),
            Layer.provide(Host.layerTest(options.host))
          )).pipe(Effect.flatMap((context) => Context.get(context, LettaAppServer).connection))
          const listed = yield* conn.call(
            (request_id) => ({ type: "list_models", request_id }),
            Schema.Struct({
              success: Schema.optional(Schema.Boolean),
              entries: Schema.Array(Schema.Record(Schema.String, Schema.Unknown))
            })
          )
          assert.deepStrictEqual(Arr.map(listed.entries, (entry) => entry["handle"]), [
            "lmstudio/mock-model",
            "lmstudio/mock-vision-model"
          ])
          const argsOf = (entry: Readonly<Record<string, unknown>>) =>
            Predicate.isObject(entry["updateArgs"]) ? entry["updateArgs"] : {}
          const keys = Arr.flatMap(listed.entries, (entry) => [...Rec.keys(entry), ...Rec.keys(argsOf(entry))])
          assert.deepStrictEqual(Arr.filter(keys, (key) => /input|modal|vision|image/i.test(key)), [])
          assert.deepStrictEqual(argsOf(listed.entries[0] ?? {}), argsOf(listed.entries[1] ?? {}))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    /** The Letta conversation of a session, from lacp's record of it. */
    const conversationOf = (host: E2eHost, sessionId: string) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const record = yield* fs.readFileString(
          host.path.join(host.home, ".letta", "lacp", "sessions", `session-${sessionId}.json`)
        )
        const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({
          conversationId: Schema.String
        })))
        return (yield* decode(record)).conversationId
      })
    /** A connection to an App Server of its own on the host, without lacp's session layer. */
    const connectTo = (host: E2eHost) => {
      const options = optionsOn(host)
      return Layer.build(realLetta.pipe(
        Layer.provide(LacpConfig.layerTest(options.config)),
        Layer.provide(Host.layerTest(options.host))
      )).pipe(Effect.flatMap((context) => Context.get(context, LettaAppServer).connection))
    }
    const isUser = (u: any) => u.sessionUpdate === "user_message" || u.sessionUpdate === "user_message_chunk"
    /**
     * The user messages a client holds after applying updates as ACP v2 describes: a `user_message` with
     * `content` replaces what the message holds, and a chunk appends one block to it.
     */
    const userMessages = (updates: ReadonlyArray<any>) => {
      const messages = new Map<string, Array<unknown>>()
      for (const u of Arr.filter(updates, isUser)) {
        const held = messages.get(u.messageId) ?? []
        messages.set(
          u.messageId,
          u.sessionUpdate === "user_message_chunk" ? [...held, u.content] : [...(u.content ?? held)]
        )
      }
      return Arr.map(Arr.fromIterable(messages), ([messageId, content]) => ({ messageId, content }))
    }

    // #37: Letta Code 0.34.98 stores an image of a prompt in the message, as a part
    // `{ type: "image", source: { type: "base64", media_type, data } }` among the text parts (its own
    // `<system-reminder>` parts and lacp's come before the first prompt's), and returns it so in
    // `conversation_messages_list`. A replay sends it on, in its place, under the prompt's id.
    it.live(
      "ACP v2 and v1: a later lacp replays stored prompts with their images, as their live echoes were",
      () =>
        Effect.gen(function*() {
          const lmStudioUrl = yield* serveScriptedModel(scriptedModel)
          const host = yield* makeHost({ _tag: "Model", lmStudioUrl })
          const other = yield* tempDirectory("lacp-e2e-other-")
          const image = (data: string) => ({ type: "image", data, mimeType: "image/png" })
          const words = (text: string) => ({ type: "text", text })
          // Two small images and one of about 0.7 MB (960,000 characters of base64), all within what
          // Letta Code stores as it was sent (2000 by 2000 pixels, 5 MiB of base64).
          const small = noisePng(8, 8)
          const large = noisePng(600, 400)
          const prompts = [
            // An image alone, and the session's first prompt: Letta's reminders and lacp's are its only text.
            [image(png)],
            [words("what is this?"), image(png)],
            [image(png), words("between"), image(small), words("after")],
            [words("and this one?"), image(large)]
          ]
          const { live, sessionId } = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const sessionId = (yield* client.request("session/new", {
              cwd: host.cwd,
              additionalDirectories: [other]
            })).result.sessionId as string
            const selected = yield* client.request("session/set_config_option", {
              sessionId,
              configId: "model",
              type: "id",
              value: "lmstudio/mock-vision-model"
            })
            assert.isUndefined(selected.error)
            const from = (yield* client.updates).length
            for (const prompt of prompts) assert.isString(yield* turn(client, sessionId, prompt))
            return { live: userMessages((yield* client.updates).slice(from)), sessionId }
          }).pipe(Effect.scoped)
          assert.deepStrictEqual(Arr.map(live, (m) => m.content), prompts)

          // The stored shape. If this fails, Letta Code stores an image another way: look at #37 again.
          const rows = yield* Effect.gen(function*() {
            const conn = yield* connectTo(host)
            const stored = yield* rowsOf(conn, yield* conversationOf(host, sessionId))
            return Arr.filter(stored, (row) => row.message_type === "user_message")
          }).pipe(Effect.scoped)
          assert.deepStrictEqual(Arr.map(rows, (row): string => row.otid), Arr.map(live, (m) => m.messageId))
          const partTypes = (row: any) => Arr.map(row.content as Array<any>, (part): string => part.type)
          const reminders = Arr.filter(
            rows[0].content as Array<any>,
            (part) => part.type === "text" && Str.startsWith(part.text, "<system-reminder>")
          )
          assert.isAbove(reminders.length, 1)
          assert.isTrue(Arr.some(reminders, (part) => Str.includes(part.text, other)))
          assert.deepStrictEqual(partTypes(rows[0]), [...Arr.map(reminders, () => "text"), "image"])
          assert.deepStrictEqual(Arr.map(rows.slice(1), partTypes), [
            ["text", "image"],
            ["image", "text", "image", "text"],
            ["text", "image"]
          ])
          assert.deepStrictEqual(rows[2].content[2], {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: small }
          })

          // A later lacp, on v2: each prompt emptied and rebuilt, under its id, as its echo was.
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const from = (yield* client.updates).length
            const resumed = yield* client.request("session/resume", {
              sessionId,
              cwd: host.cwd,
              additionalDirectories: [other],
              replayFrom: { type: "start" }
            })
            assert.isUndefined(resumed.error)
            const replayed = (yield* client.updates).slice(from)
            assert.deepStrictEqual(userMessages(replayed), live)
            assert.deepStrictEqual(
              pipe(
                Arr.filter(replayed, (u) => u.sessionUpdate === "user_message"),
                Arr.map((u) => [u.messageId, u.content])
              ),
              Arr.map(live, (m) => [m.messageId, []])
            )
            // Every prompt is followed by an answer, the image-only one too.
            assert.deepStrictEqual(
              pipe(messageIds(replayed), Arr.filter((m) => m.kind !== "thought"), Arr.map((m) => m.kind)),
              Arr.flatMap(prompts, () => ["user", "agent"])
            )
            assert.isFalse(Str.includes(yield* encodeJson(replayed), "system-reminder"))
          }).pipe(Effect.scoped)

          // And on v1: `session/load` sends the same chunks.
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeV1)
            const loaded = yield* client.request("session/load", { sessionId, cwd: host.cwd, mcpServers: [] })
            assert.isUndefined(loaded.error)
            const replayed = yield* client.updates
            assert.deepStrictEqual(userMessages(replayed), live)
            assert.isFalse(Str.includes(yield* encodeJson(replayed), "system-reminder"))
          }).pipe(Effect.scoped)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      180_000
    )

    // #38: two images of about 2.5 MB each are a page of over 4 MiB, which Letta Code 0.34.98 does not answer.
    // Each row alone is under it, so the history is read in smaller pages and nothing is missing.
    it.live(
      "ACP v2: a history whose images are over 4 MiB together replays whole, in smaller pages",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost()
          const first = noisePng(800, 780)
          const second = noisePng(780, 800)
          assert.isAbove(first.length + second.length, 4 * 1024 * 1024)
          const image = (data: string) => ({ type: "image", data, mimeType: "image/png" })
          const prompts = [
            [{ type: "text", text: "one" }],
            [image(first)],
            [{ type: "text", text: "between" }, image(second)],
            [{ type: "text", text: "two" }]
          ]
          const sessionId = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            for (const prompt of prompts) assert.isString(yield* turn(client, sessionId, prompt))
            return sessionId
          }).pipe(Effect.scoped)
          const client = yield* serveOn(host)
          yield* client.request("initialize", initializeHybrid)
          const from = (yield* client.updates).length
          const resumed = yield* client.request("session/resume", {
            sessionId,
            cwd: host.cwd,
            replayFrom: { type: "start" }
          })
          assert.isUndefined(resumed.error)
          const replayed = (yield* client.updates).slice(from)
          assert.deepStrictEqual(Arr.map(userMessages(replayed), (m) => m.content), prompts)
          // All of it was read: the marker ends the replay, and no gap follows it.
          const marker = Option.getOrThrow(Arr.findFirstIndex(replayed, (u) => u.sessionUpdate === "replay_complete"))
          assert.deepStrictEqual(
            Arr.filter(replayed.slice(marker + 1), (u) => u.sessionUpdate === "tool_call_update"),
            []
          )
          assert.isString(yield* turn(client, sessionId, "again"))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      240_000
    )

    // What Letta Code does not return, and what lacp replays all the same (#38, found with #37). Letta Code
    // 0.34.98 sends no frame over 4 MiB (`WIRE_LIMITS.SCOPE_BYTES` in its source): an answer that would be
    // larger is dropped, without an error frame, and the request is never answered. It stores an image of
    // up to 5 MiB of base64 in its row, so one row can be over the frame alone. lacp reads such a history
    // in smaller pages and past the row (see `src/letta/History.ts`).
    // If the first part fails, Letta Code answers a large page now: look at `src/letta/Dropped.ts` again.
    it.live(
      "a conversation with an image over 4 MiB replays around it, and Letta Code answers no page that holds it",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost()
          // About 5.1 MB of base64: under what Letta Code shrinks (5 MiB), over what it sends (4 MiB).
          const data = noisePng(1280, 1000)
          assert.isAbove(data.length, 4 * 1024 * 1024)
          assert.isBelow(data.length, 5 * 1024 * 1024)
          const sessionId = yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const sessionId = (yield* client.request("session/new", { cwd: host.cwd })).result.sessionId as string
            assert.isString(yield* turn(client, sessionId, "before"))
            assert.isString(yield* turn(client, sessionId, [{ type: "image", data, mimeType: "image/png" }]))
            assert.isString(yield* turn(client, sessionId, "after"))
            return sessionId
          }).pipe(Effect.scoped)

          // What Letta Code does, asked directly.
          yield* Effect.gen(function*() {
            const conn = yield* connectTo(host)
            assert.strictEqual(conn.info.backend, "local")
            const conversation_id = yield* conversationOf(host, sessionId)
            const list = (query: Record<string, unknown>) =>
              conn.call(
                (request_id) => ({ type: "conversation_messages_list", request_id, conversation_id, query }),
                Schema.Struct({
                  success: Schema.optional(Schema.Boolean),
                  messages: Schema.Array(Schema.Struct({ id: Schema.String, message_type: Schema.String }))
                }),
                { timeout: "8 seconds" }
              ).pipe(Effect.map((answer) => Arr.map(answer.messages, (row) => `${row.id} ${row.message_type}`)))
            // The rows before the image are read.
            assert.deepStrictEqual(
              yield* Effect.result(list({ limit: 2, order: "asc" })),
              Result.succeed(["ui-msg-1 user_message", "ui-msg-2 assistant_message"])
            )
            // The page with the image is not answered, and neither is the image's row alone.
            assert.isTrue(Result.isFailure(yield* Effect.result(list({ limit: 100, order: "desc" }))))
            assert.isTrue(Result.isFailure(yield* Effect.result(list({ limit: 1, order: "asc", after: "ui-msg-2" }))))
            // The request sent after such a page is answered, which is how lacp tells without waiting it out.
            const began = yield* Clock.currentTimeMillis
            assert.isTrue(Option.isNone(
              yield* Dropped.orDropped(conn, Dropped.graceOf(conn, Option.none()), list({ limit: 100, order: "desc" }))
            ))
            assert.isBelow((yield* Clock.currentTimeMillis) - began, 6000)
            // The conversation's record lists the ids of its messages, the image's too, and `before` takes it.
            const record = yield* conn.call(
              (request_id) => ({ type: "conversation_retrieve", request_id, conversation_id }),
              Schema.Struct({
                success: Schema.optional(Schema.Boolean),
                conversation: Schema.Struct({ in_context_message_ids: Schema.Array(Schema.String) })
              })
            )
            assert.deepStrictEqual(
              record.conversation.in_context_message_ids,
              Arr.map(Arr.range(1, 6), (n) => `ui-msg-${n}`)
            )
            assert.deepStrictEqual(
              yield* list({ limit: 1, order: "desc", before: "ui-msg-3" }),
              ["ui-msg-2 assistant_message"]
            )
            // A cursor that is no row's id is ignored: the answer begins at the newest row.
            assert.deepStrictEqual(
              yield* list({ limit: 1, order: "desc", before: "ui-msg-99" }),
              ["ui-msg-6 assistant_message"]
            )
            // So the history is read around the row.
            const read = yield* History.read(conn, conversation_id, {
              rows: 1000,
              grace: Dropped.graceOf(conn, Option.none())
            })
            assert.deepStrictEqual(
              Arr.map(Arr.reverse(read.entries), (entry: any): string => entry._tag === "Row" ? entry.row.id : "none"),
              ["ui-msg-1", "ui-msg-2", "none", "ui-msg-4", "ui-msg-5", "ui-msg-6"]
            )
            assert.deepStrictEqual({ more: read.more, blocked: read.blocked }, { more: false, blocked: false })
          }).pipe(Effect.scoped)

          const texts = (updates: ReadonlyArray<any>) =>
            pipe(
              Arr.filter(updates, (u) => u.sessionUpdate === "user_message_chunk"),
              Arr.map((u): string => u.content.text)
            )

          // A later lacp, on v1: `session/load` succeeds, with the messages around the image.
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeV1)
            const loaded = yield* client.request("session/load", { sessionId, cwd: host.cwd, mcpServers: [] })
            assert.isUndefined(loaded.error)
            const replayed = yield* client.updates
            assert.deepStrictEqual(texts(replayed), ["before", "after"])
            assert.isFalse(Str.includes(yield* encodeJson(replayed), Str.slice(data, 0, 64)))
          }).pipe(Effect.scoped)

          // And on v2: the replay succeeds, holds the same messages, and says what is missing.
          yield* Effect.gen(function*() {
            const client = yield* serveOn(host)
            yield* client.request("initialize", initializeHybrid)
            const from = (yield* client.updates).length
            const began = yield* Clock.currentTimeMillis
            const resumed = yield* client.request("session/resume", {
              sessionId,
              cwd: host.cwd,
              replayFrom: { type: "start" }
            })
            assert.isUndefined(resumed.error)
            // Three dropped answers, each known after about two seconds: not the 60 seconds of a request's wait.
            assert.isBelow((yield* Clock.currentTimeMillis) - began, 30_000)
            const replayed = (yield* client.updates).slice(from)
            assert.deepStrictEqual(texts(replayed), ["before", "after"])
            // The image's answer is there: only the image's own message is missing.
            assert.deepStrictEqual(
              pipe(messageIds(replayed), Arr.filter((m) => m.kind !== "thought"), Arr.map((m) => m.kind)),
              ["user", "agent", "agent", "user", "agent"]
            )
            const marker = Option.getOrThrow(
              Arr.findFirstIndex(replayed, (u) => u.sessionUpdate === "replay_complete")
            )
            // T3 Code is told with a finished tool call, right after the marker.
            assert.include(replayed[marker + 1], {
              sessionUpdate: "tool_call_update",
              title: "Some messages are not shown"
            })
            assert.isFalse(Str.includes(yield* encodeJson(replayed), Str.slice(data, 0, 64)))
            // The session runs.
            assert.isString(yield* turn(client, sessionId, "again"))
          }).pipe(Effect.scoped)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      240_000
    )
  })
})
