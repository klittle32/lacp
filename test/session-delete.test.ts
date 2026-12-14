/**
 * ACP v2 `session/delete`: lacp forgets the session and never touches the
 * Letta conversation.
 *
 * A deleted session leaves `session/list` and no id of its conversation opens
 * again, in this lacp and in a later one on the same home. Every test checks
 * what Letta was sent: nothing that deletes or changes a conversation.
 */
import { NodePath, NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Record as Rec,
  Ref,
  Schema,
  type Scope
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { SessionIds } from "../src/agent/SessionIds.ts"
import { Host } from "../src/Host.ts"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import {
  idle,
  initializeHybrid,
  initializeV1,
  isInput,
  sent,
  startWith,
  type TestClient,
  text,
  unanswered
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const NOT_FOUND = -32002
const REQUEST_CANCELLED = -32800
const INTERNAL_ERROR = -32603
const INVALID_PARAMS = -32602
const METHOD_NOT_FOUND = -32601

const Json = Schema.fromJsonString(Schema.Unknown)
const decodeJson = Schema.decodeUnknownEffect(Json)
const encodeJson = Schema.encodeEffect(Json)

const { cwd: fixtures, holdServer } = Effect.runSync(
  Effect.gen(function*() {
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL("./fixtures/mcp-hold-server.mjs", import.meta.url))
    return { holdServer: file, cwd: path.dirname(file) }
  }).pipe(Effect.provide(NodePath.layer))
)

const home = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "lacp-delete-" }))

/** One lacp process on `home`. Each call is a new process: only the files are shared. */
const lacp = (fake: Fake.FakeLetta, dir: string, initialize: unknown = initializeHybrid) =>
  startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
    config: { agentId: Option.some(Fake.AGENT_ID) },
    host: { home: dir, cwd: "/work" }
  }).pipe(Effect.tap((client) => client.request("initialize", initialize)))

const sessionsDirectory = (dir: string) => Effect.map(Path.Path, (path) => path.join(dir, ".letta", "lacp", "sessions"))

/** The files of a home's session records, sorted. */
const files = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* sessionsDirectory(dir)
  if (!(yield* fs.exists(directory))) return []
  return Arr.sort(yield* fs.readDirectory(directory), (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0)
})

const stored = Effect.fnUntraced(function*(dir: string, name: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return (yield* decodeJson(yield* fs.readFileString(path.join(yield* sessionsDirectory(dir), name)))) as Record<
    string,
    unknown
  >
})

/** Puts files in a home's session directory, as some lacp process left them. */
const leave = Effect.fnUntraced(function*(dir: string, records: Record<string, unknown>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* sessionsDirectory(dir)
  yield* fs.makeDirectory(directory, { recursive: true })
  for (const [name, content] of Rec.toEntries(records)) {
    yield* fs.writeFileString(path.join(directory, name), yield* encodeJson(content))
  }
})

/** Makes Letta list these conversations (it lists `conv-a` and `conv-b` otherwise). */
const lettaLists = (fake: Fake.FakeLetta, ids: ReadonlyArray<string>) =>
  fake.on("conversation_list", () => ({
    success: true,
    conversations: Arr.map(ids, (id) => ({
      id,
      agent_id: Fake.AGENT_ID,
      summary: `About ${id}`,
      last_message_at: "2026-12-01T10:00:00Z"
    }))
  }))

const listed = (client: TestClient) =>
  client.request("session/list", {}).pipe(
    Effect.map((reply) => Arr.map(reply.result.sessions as Array<any>, (s) => s.sessionId as string))
  )

const resume = (client: TestClient, sessionId: string) => client.request("session/resume", { sessionId, cwd: "/work" })

const remove = (client: TestClient, sessionId: string) => client.request("session/delete", { sessionId })

/** A new session with one finished turn, so it has a Letta conversation. */
const prompted = Effect.fnUntraced(function*(fake: Fake.FakeLetta, client: TestClient, value: string) {
  const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
  const from = (yield* client.updates).length
  yield* client.request("session/prompt", { sessionId, prompt: text(value) })
  const conversation = yield* fake.conversation
  yield* fake.emit(Fake.turnFinished(conversation))
  yield* client.update(idle, from)
  return { sessionId, conversation }
})

/** A new session whose first turn is still running. */
const running = Effect.fnUntraced(function*(
  fake: Fake.FakeLetta,
  client: TestClient,
  value: string,
  params: Record<string, unknown> = { cwd: "/work" }
) {
  const sessionId = (yield* client.request("session/new", params)).result.sessionId as string
  yield* client.request("session/prompt", { sessionId, prompt: text(value) })
  yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === value)
  return { sessionId, conversation: yield* fake.conversation }
})

/** The commands that only read from Letta. */
const READS = new Set([
  "app_server_info",
  "agent_retrieve",
  "list_models",
  "conversation_list",
  "conversation_retrieve",
  "conversation_messages_list",
  "get_cwd_map"
])

/** Waits until `check` holds. */
const until = (check: Effect.Effect<boolean>): Effect.Effect<void> =>
  Effect.flatMap(check, (ok) => ok ? Effect.void : Effect.sleep("5 millis").pipe(Effect.andThen(until(check))))

const count = (fake: Fake.FakeLetta) => Ref.get(fake.commands).pipe(Effect.map((all) => all.length))

/**
 * Asserts what Letta was sent from command `from` on: nothing that deletes,
 * archives or changes a conversation, an agent or a message. Only reads, plus
 * the kinds a test names: what closing a session sends (`abort_message` for
 * its turn, the answer to a tool call in flight), or attaching to a
 * conversation that is still there (`runtime_start` with its id).
 */
const lettaUntouched = Effect.fnUntraced(function*(
  fake: Fake.FakeLetta,
  from: number,
  also: ReadonlyArray<string> = []
) {
  const since = (yield* Ref.get(fake.commands)).slice(from) as Array<any>
  const kinds = Arr.dedupe(Arr.map(since, (c) => c.type as string))
  assert.deepStrictEqual(Arr.filter(kinds, (kind) => !READS.has(kind) && !Arr.contains(also, kind)), [])
  assert.deepStrictEqual(Arr.filter(kinds, (kind) => /delete|archive|remove|update/.test(kind)), [])
  // Attaching to a conversation is not creating one.
  assert.isFalse(Arr.some(since, (c) => c.type === "runtime_start" && c.create_conversation !== undefined))
})

const live = <A, E>(
  name: string,
  body: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>
) => it.live(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

describe("session/delete is advertised to v2 clients only", () => {
  live(
    "v2 advertises `session.delete` and serves the method",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: yield* home, cwd: "/work" }
      })
      const reply = yield* client.request("initialize", initializeHybrid)
      assert.deepStrictEqual(reply.result.capabilities.session.delete, {})
      assert.deepStrictEqual((yield* remove(client, "lacp-never")).result, {})
    })
  )

  live(
    "v1 advertises nothing new and has no `session/delete`",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: dir, cwd: "/work" }
      })
      const reply = yield* client.request("initialize", initializeV1)
      assert.deepStrictEqual(reply.result.agentCapabilities, {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} }
      })
      const before = yield* count(fake)
      assert.strictEqual((yield* remove(client, "conv-a")).error?.code, METHOD_NOT_FOUND)
      // The refused call forgot nothing.
      assert.deepStrictEqual(yield* listed(client), ["conv-a", "conv-b"])
      assert.deepStrictEqual(yield* files(dir), [])
      yield* lettaUntouched(fake, before)
    })
  )
})

describe("deleting a session that never had a prompt", () => {
  live(
    "drops it: nothing is written, nothing reaches Letta, and its id no longer opens here",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
      assert.strictEqual(
        (yield* client.request("session/prompt", { sessionId, prompt: text("hi") })).error?.code,
        NOT_FOUND
      )
      // `session/close` and a second delete are the two requests a deleted session still answers.
      assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})

      // It had no conversation, so there is nothing to hide and no marker to keep.
      assert.deepStrictEqual(yield* files(dir), [])
      assert.deepStrictEqual(yield* sent(fake, "runtime_start"), [])
      yield* lettaUntouched(fake, before)
    })
  )

  live(
    "a later lacp opens the id as the empty session any unused `lacp-` id is",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const first = yield* lacp(fake, dir)
      const sessionId = (yield* first.request("session/new", { cwd: "/work" })).result.sessionId as string
      yield* remove(first, sessionId)

      // Known gap: with no conversation there is no file, and lacp keeps none per probe session.
      const later = yield* lacp(fake, dir)
      assert.isDefined((yield* resume(later, sessionId)).result)
      assert.deepStrictEqual(yield* sent(fake, "runtime_start"), [])
      assert.notInclude(yield* listed(later), sessionId)
    })
  )
})

describe("deleting a session that has a conversation", () => {
  live(
    "hides it from session/list and from every id it has, now and in a later lacp",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const kept = yield* prompted(fake, client, "keep me")
      const gone = yield* prompted(fake, client, "forget me")
      yield* lettaLists(fake, [gone.conversation, kept.conversation])
      assert.deepStrictEqual(yield* listed(client), [gone.sessionId, kept.sessionId])
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, gone.sessionId)).result, {})

      const check = Effect.fnUntraced(function*(each: TestClient) {
        assert.deepStrictEqual(yield* listed(each), [kept.sessionId])
        // Its `lacp-` id, and the conversation's own id, which would otherwise open the same conversation.
        assert.strictEqual((yield* resume(each, gone.sessionId)).error?.code, NOT_FOUND)
        assert.strictEqual((yield* resume(each, gone.conversation)).error?.code, NOT_FOUND)
        assert.strictEqual(
          (yield* each.request("session/resume", {
            sessionId: gone.sessionId,
            cwd: "/work",
            replayFrom: { type: "start" }
          })).error?.code,
          NOT_FOUND
        )
        assert.strictEqual(
          (yield* each.request("session/prompt", { sessionId: gone.sessionId, prompt: text("again") })).error?.code,
          NOT_FOUND
        )
        assert.strictEqual(
          (yield* each.request("session/set_config_option", {
            sessionId: gone.sessionId,
            configId: "mode",
            type: "id",
            value: "standard"
          })).error?.code,
          NOT_FOUND
        )
      })
      yield* check(client)
      // Nothing was asked of Letta about the deleted conversation: no resume got as far as its runtime.
      yield* lettaUntouched(fake, before)
      assert.strictEqual(yield* fake.runtimes, 1)

      // The marker is the conversation's own record. The session's record still maps its id.
      const marker = yield* stored(dir, `session-${gone.conversation}.json`)
      assert.strictEqual(marker["sessionId"], gone.conversation)
      assert.isString(marker["deletedAt"])
      assert.deepStrictEqual(yield* stored(dir, `session-${gone.sessionId}.json`), {
        version: 1,
        sessionId: gone.sessionId,
        conversationId: gone.conversation
      })

      const restarted = yield* count(fake)
      yield* check(yield* lacp(fake, dir))
      yield* lettaUntouched(fake, restarted)

      // The session next to it is untouched.
      const again = yield* lacp(fake, dir)
      assert.isDefined((yield* resume(again, kept.sessionId)).result)
    })
  )

  live(
    "v1 on the same home: session/load and session/resume of both ids fail, and it is not listed",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const v2 = yield* lacp(fake, dir)
      const gone = yield* prompted(fake, v2, "forget me")
      yield* lettaLists(fake, [gone.conversation, "conv-other"])
      yield* remove(v2, gone.sessionId)
      const before = yield* count(fake)

      const v1 = yield* lacp(fake, dir, initializeV1)
      assert.deepStrictEqual(yield* listed(v1), ["conv-other"])
      for (const method of ["session/load", "session/resume"]) {
        for (const sessionId of [gone.sessionId, gone.conversation]) {
          const reply = yield* v1.request(method, { sessionId, cwd: "/work", mcpServers: [] })
          assert.strictEqual(reply.error?.code, NOT_FOUND, `${method} ${sessionId}`)
        }
      }
      // Nothing of the deleted conversation was replayed.
      assert.deepStrictEqual(yield* v1.updates, [])
      yield* lettaUntouched(fake, before)
    })
  )

  live(
    "a session opened on a conversation id is forgotten under that id",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      assert.isDefined((yield* resume(client, "conv-a")).result)
      assert.strictEqual(yield* fake.runtimes, 1)
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, "conv-a")).result, {})
      assert.strictEqual(yield* fake.runtimes, 0)
      assert.deepStrictEqual(yield* listed(client), ["conv-b"])
      assert.strictEqual((yield* resume(client, "conv-a")).error?.code, NOT_FOUND)
      yield* lettaUntouched(fake, before)

      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual(yield* listed(later), ["conv-b"])
      assert.strictEqual((yield* resume(later, "conv-a")).error?.code, NOT_FOUND)
      assert.isDefined((yield* resume(later, "conv-b")).result)
    })
  )

  live(
    "deleting the conversation's own id also closes and hides the `lacp-` session open on it",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* prompted(fake, client, "hello")
      yield* lettaLists(fake, [conversation])
      assert.strictEqual(yield* fake.runtimes, 1)
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, conversation)).result, {})
      assert.strictEqual(yield* fake.runtimes, 0)
      assert.deepStrictEqual(yield* listed(client), [])
      assert.strictEqual(
        (yield* client.request("session/prompt", { sessionId, prompt: text("more") })).error?.code,
        NOT_FOUND
      )
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
      yield* lettaUntouched(fake, before)
    })
  )

  live(
    "continuing the conversation elsewhere does not bring it back",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* prompted(fake, client, "hello")
      yield* remove(client, sessionId)

      // Another Letta client wrote to it since: Letta lists it as the most recent conversation.
      yield* fake.on("conversation_list", () => ({
        success: true,
        conversations: [{
          id: conversation,
          agent_id: Fake.AGENT_ID,
          summary: "Continued",
          last_message_at: "2099-01-01T00:00:00Z"
        }]
      }))
      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual(yield* listed(later), [])
      assert.strictEqual((yield* resume(later, sessionId)).error?.code, NOT_FOUND)
    })
  )
})

describe("deleting a session that is busy", () => {
  live(
    "ends a running turn and answers its held prompts first, as session/close does",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* running(fake, client, "work on it")
      const held = yield* client.start("session/prompt", { sessionId, prompt: text("and then this") })
      yield* client.dispatched
      yield* lettaLists(fake, [conversation])
      const before = yield* count(fake)

      const deleted = yield* remove(client, sessionId)
      assert.deepStrictEqual(deleted.result, {})
      // By the time the delete is answered, the client has the end of the turn.
      assert.deepStrictEqual(Arr.map(Arr.filter(yield* client.updates, idle), (u) => u.stopReason), ["cancelled"])
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      assert.strictEqual(yield* fake.runtimes, 0)

      // Letta was told to stop the turn, and nothing else. The held prompt never reached it.
      yield* lettaUntouched(fake, before, ["abort_message"])
      assert.strictEqual((yield* sent(fake, "abort_message")).length, 1)
      assert.strictEqual(Arr.filter(yield* Ref.get(fake.commands), isInput).length, 1)
      assert.deepStrictEqual(yield* listed(client), [])
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
    })
  )

  live(
    "withdraws a permission request the client still has, and leaves the approval to Letta",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      yield* client.setPermissionPolicy(unanswered)
      const { conversation, sessionId } = yield* running(fake, client, "edit it")
      const withdrawn = yield* client.next((m) => m.method === "$/cancel_request").pipe(Effect.forkChild)
      yield* fake.emit({
        type: "control_request",
        request_id: "perm-delete",
        runtime: Fake.runtime(conversation),
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "npm test", description: "Run tests" },
          tool_call_id: "call-delete",
          permission_suggestions: [],
          blocked_path: null
        }
      })
      // This session's own request, which the client now holds open.
      yield* until(Effect.map(client.agentRequests, (all) => all.length > 0))
      const [asked] = yield* client.agentRequests
      assert.strictEqual(asked?.method, "session/request_permission")
      assert.strictEqual(asked?.params.sessionId, sessionId)
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      assert.strictEqual((yield* Fiber.join(withdrawn)).params.requestId, asked?.id)
      assert.strictEqual(yield* fake.runtimes, 0)
      // No approval was answered on the client's behalf.
      yield* lettaUntouched(fake, before, ["abort_message"])
      assert.deepStrictEqual(Arr.filter(yield* sent(fake, "input"), (c) => c.payload.kind === "approval_response"), [])
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
    })
  )

  live(
    "answers Letta for an MCP tool call still in flight",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* running(fake, client, "hold on", {
        cwd: fixtures,
        mcpServers: [{ type: "stdio", name: "hold", command: process.execPath, args: [holdServer], env: [] }]
      })
      const call = (id: string, tool: string, input: Record<string, unknown>) => ({
        type: "external_tool_call_request",
        request_id: id,
        runtime: Fake.runtime(conversation),
        tool_call_id: `call-${id}`,
        tool_name: `mcp__hold__${tool}`,
        input
      })
      const isResult = (id: string) => (c: any) => c.type === "external_tool_call_response" && c.request_id === id
      yield* fake.emit(call("held-delete", "hold", { key: "held-delete" }))
      // Frames are handled in order, so the held call is in flight once a later call is answered.
      yield* fake.emit(call("probe-delete", "cancelled", {}))
      yield* fake.waitFor(isResult("probe-delete"))
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      const results = Arr.filter(yield* sent(fake, "external_tool_call_response"), isResult("held-delete"))
      assert.deepStrictEqual(Arr.map(results, (c) => c.result.is_error), [true])
      assert.strictEqual(yield* fake.runtimes, 0)
      yield* lettaUntouched(fake, before, ["abort_message", "external_tool_call_response"])
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
    })
  )

  live(
    "forgets the conversation a first prompt was still creating",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const creating = yield* fake.gate("runtime_start")
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const first = yield* client.start("session/prompt", { sessionId, prompt: text("first") })
      yield* creating.entered
      const deleting = yield* client.start("session/delete", { sessionId })
      yield* client.dispatched
      // The delete waits for the conversation, so it cannot miss it.
      assert.isTrue(Option.isNone(yield* deleting.response.pipe(Effect.timeoutOption("100 millis"))))
      yield* creating.open

      assert.deepStrictEqual((yield* deleting.response).result, {})
      assert.strictEqual((yield* first.response).error?.code, REQUEST_CANCELLED)
      const conversation = yield* fake.conversation
      yield* lettaLists(fake, [conversation])
      assert.deepStrictEqual(yield* listed(client), [])
      assert.strictEqual((yield* resume(client, sessionId)).error?.code, NOT_FOUND)
      assert.strictEqual((yield* resume(client, conversation)).error?.code, NOT_FOUND)
      assert.strictEqual(yield* fake.runtimes, 0)
      // The prompt itself never reached Letta.
      assert.deepStrictEqual(Arr.filter(yield* Ref.get(fake.commands), isInput), [])
      assert.deepStrictEqual(yield* listed(yield* lacp(fake, dir)), [])
    })
  )

  live(
    "a resume and a delete of the same session at once leave it deleted and closed",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const resuming = yield* client.start("session/resume", { sessionId: "conv-a", cwd: "/work" })
      const deleting = yield* client.start("session/delete", { sessionId: "conv-a" })
      assert.isDefined((yield* resuming.response).result)
      assert.deepStrictEqual((yield* deleting.response).result, {})
      assert.strictEqual(yield* fake.runtimes, 0)
      assert.strictEqual((yield* resume(client, "conv-a")).error?.code, NOT_FOUND)
      assert.deepStrictEqual(yield* listed(client), ["conv-b"])
    })
  )
})

describe("deleting what is not there", () => {
  live(
    "succeeds silently for a repeated delete and for ids lacp never saw",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* prompted(fake, client, "hello")
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      const marker = yield* stored(dir, `session-${conversation}.json`)
      // Again, under both of its ids, and in a later lacp: the first delete stands.
      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      assert.deepStrictEqual((yield* remove(client, conversation)).result, {})
      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual((yield* remove(later, sessionId)).result, {})
      assert.deepStrictEqual(yield* stored(dir, `session-${conversation}.json`), marker)

      // An id lacp could have issued but did not, and a conversation Letta does not have.
      assert.deepStrictEqual((yield* remove(later, "lacp-00000000-0000-4000-8000-000000000000")).result, {})
      assert.deepStrictEqual((yield* remove(later, "missing")).result, {})
      assert.strictEqual((yield* resume(later, "missing")).error?.code, NOT_FOUND)
      // Delete asks Letta nothing, about any of them.
      yield* lettaUntouched(fake, before)
      assert.deepStrictEqual(yield* sent(fake, "conversation_retrieve"), [])
    })
  )

  live(
    "an id that is no session id is not a file name: it succeeds and writes nothing",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const before = yield* count(fake)
      for (const sessionId of ["../../escape", "a/b", "", " ", "conv a", "lacp-../x"]) {
        assert.deepStrictEqual((yield* remove(client, sessionId)).result, {}, sessionId)
      }
      assert.deepStrictEqual(yield* files(dir), [])
      assert.deepStrictEqual(yield* fs.readDirectory(path.join(dir, ".letta")).pipe(Effect.orElseSucceed(() => [])), [])
      yield* lettaUntouched(fake, before)
    })
  )

  live(
    "rejects a request without a session id as invalid params",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      for (const params of [{}, { sessionId: 7 }, { sessionId: null }, { sessionId: ["conv-a"] }]) {
        assert.strictEqual((yield* client.request("session/delete", params)).error?.code, INVALID_PARAMS)
      }
      assert.deepStrictEqual(yield* listed(client), ["conv-a", "conv-b"])
      assert.deepStrictEqual(yield* files(dir), [])
    })
  )

  live(
    "a conversation of another agent is forgotten like any other id, and Letta is not asked",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      yield* fake.on("conversation_retrieve", (command: any) => ({
        success: true,
        conversation: { id: command.conversation_id, agent_id: "agent-other", summary: "Theirs" }
      }))
      const client = yield* lacp(fake, dir)
      const before = yield* count(fake)
      assert.deepStrictEqual((yield* remove(client, "conv-theirs")).result, {})
      yield* lettaUntouched(fake, before)
      assert.deepStrictEqual(yield* sent(fake, "conversation_retrieve"), [])
      assert.strictEqual((yield* resume(client, "conv-theirs")).error?.code, NOT_FOUND)
      // This agent's own conversations are all still listed.
      assert.deepStrictEqual(yield* listed(client), ["conv-a", "conv-b"])
    })
  )
})

describe("a delete that does not finish", () => {
  live(
    "cancelled while it waits for the turn to end: the session is open, listed and not forgotten",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const aborting = yield* fake.gate("abort_message")
      const { conversation, sessionId } = yield* running(fake, client, "keep going")
      yield* lettaLists(fake, [conversation])

      const deleting = yield* client.start("session/delete", { sessionId })
      yield* aborting.entered
      yield* client.notify("$/cancel_request", { requestId: deleting.id })
      assert.strictEqual((yield* deleting.response).error?.code, REQUEST_CANCELLED)

      assert.strictEqual(yield* fake.runtimes, 1)
      assert.deepStrictEqual(yield* listed(client), [sessionId])
      assert.notInclude(yield* files(dir), `session-${conversation}.json`)
      // The session is whole: its turn ends, and it takes the next prompt.
      yield* aborting.open
      yield* client.update(idle)
      assert.isString(
        (yield* client.request("session/prompt", { sessionId, prompt: text("still here") })).result.messageId
      )
      // A later lacp finds it too.
      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual(yield* listed(later), [sessionId])
      assert.isDefined((yield* resume(later, sessionId)).result)
    })
  )

  live(
    "the marker cannot be written: the delete fails, and the session is still listed and opens",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* home
      // A file where the directory would be: nothing can be created under it.
      yield* fs.makeDirectory(path.join(dir, ".letta"))
      yield* fs.writeFileString(path.join(dir, ".letta", "lacp"), "in the way")
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* prompted(fake, client, "hello")
      yield* lettaLists(fake, [conversation])
      const before = yield* count(fake)

      const failed = yield* remove(client, sessionId)
      assert.strictEqual(failed.error?.code, INTERNAL_ERROR)
      assert.match(failed.error?.message ?? "", /Could not delete session/)
      // Its work was stopped, as for a close, and nothing else changed: it is listed and it opens.
      assert.strictEqual(yield* fake.runtimes, 0)
      assert.deepStrictEqual(yield* listed(client), [sessionId])
      assert.isDefined((yield* resume(client, sessionId)).result)
      assert.strictEqual((yield* sent(fake, "runtime_start")).at(-1)?.conversation_id, conversation)
      yield* lettaUntouched(fake, before, ["runtime_start"])

      // Once the directory can be written, the same delete goes through.
      yield* fs.remove(path.join(dir, ".letta", "lacp"))
      assert.deepStrictEqual((yield* remove(client, sessionId)).result, {})
      assert.deepStrictEqual(yield* listed(client), [])
      assert.deepStrictEqual(yield* listed(yield* lacp(fake, dir)), [])
    })
  )

  live(
    "a newer lacp's record is not overwritten: the delete fails and the session stays",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const newer = { version: 2, sessionId: "conv-a", shape: { changed: true } }
      yield* leave(dir, { "session-conv-a.json": newer })
      const client = yield* lacp(fake, dir)

      assert.strictEqual((yield* remove(client, "conv-a")).error?.code, INTERNAL_ERROR)
      assert.deepStrictEqual(yield* stored(dir, "session-conv-a.json"), newer)
      assert.deepStrictEqual(yield* listed(client), ["conv-a", "conv-b"])
      assert.isDefined((yield* resume(client, "conv-a")).result)
    })
  )
})

describe("session/close deletes nothing", () => {
  live(
    "a closed session is still listed and resumes, in this lacp and a later one",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const { conversation, sessionId } = yield* prompted(fake, client, "hello")
      yield* lettaLists(fake, [conversation])
      const recorded = yield* files(dir)
      const before = yield* count(fake)

      assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
      yield* lettaUntouched(fake, before)
      assert.deepStrictEqual(yield* files(dir), recorded)
      assert.notProperty(yield* stored(dir, `session-${sessionId}.json`), "deletedAt")
      assert.notInclude(recorded, `session-${conversation}.json`)

      for (const each of [client, yield* lacp(fake, dir)]) {
        assert.deepStrictEqual(yield* listed(each), [sessionId])
        assert.isDefined((yield* resume(each, sessionId)).result)
      }
    })
  )
})

describe("the idempotency keys of a deleted session", () => {
  live(
    "are dropped from its record, which keeps only what maps its id",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const receipt = yield* client.request("session/prompt", {
        sessionId,
        prompt: text("hello"),
        idempotencyKey: "key-delete"
      })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.turnFinished(conversation))
      yield* client.update(idle)
      assert.deepStrictEqual((yield* stored(dir, `session-${sessionId}.json`))["promptIds"], [receipt.result.messageId])

      yield* remove(client, sessionId)
      assert.deepStrictEqual(yield* stored(dir, `session-${sessionId}.json`), {
        version: 1,
        sessionId,
        conversationId: conversation
      })
      assert.notProperty(yield* stored(dir, `session-${conversation}.json`), "promptIds")
      // A retry of the key has no session to be a retry in.
      const retry = yield* client.request("session/prompt", {
        sessionId,
        prompt: text("hello"),
        idempotencyKey: "key-delete"
      })
      assert.strictEqual(retry.error?.code, NOT_FOUND)
      assert.strictEqual(Arr.filter(yield* Ref.get(fake.commands), isInput).length, 1)
    })
  )

  live(
    "are dropped from the record of a session opened on its conversation id",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      yield* resume(client, "conv-a")
      yield* client.request("session/prompt", { sessionId: "conv-a", prompt: text("hello"), idempotencyKey: "key-a" })
      assert.lengthOf((yield* stored(dir, "session-conv-a.json"))["promptIds"] as Array<string>, 1)

      yield* remove(client, "conv-a")
      const marker = yield* stored(dir, "session-conv-a.json")
      assert.deepStrictEqual(marker, { version: 1, sessionId: "conv-a", deletedAt: marker["deletedAt"] })
      assert.isString(marker["deletedAt"])
    })
  )
})

describe("the store's marker", () => {
  /** The store of one lacp process on `home`. */
  const store = (dir: string) =>
    Layer.build(SessionIds.layer.pipe(
      Layer.provide(Host.layerTest({ home: dir })),
      Layer.provide(NodeServices.layer),
      Layer.provide(SecureRandom.layerWebCrypto)
    )).pipe(Effect.map((context) => Context.get(context, SessionIds)))

  live(
    "covers the conversation under every id, and survives a rewrite by a lacp that does not know it",
    Effect.gen(function*() {
      const dir = yield* home
      const ids = yield* store(dir)
      yield* ids.record("lacp-a", "conv-1")
      yield* ids.record("lacp-b", "conv-2")
      assert.isFalse(yield* ids.forgotten("lacp-a"))
      assert.deepStrictEqual(yield* ids.forget("lacp-a"), Option.some("conv-1"))

      for (const each of [ids, yield* store(dir)]) {
        assert.isTrue(yield* each.forgotten("lacp-a"))
        assert.isTrue(yield* each.forgotten("conv-1"))
        assert.isFalse(yield* each.forgotten("lacp-b"))
        assert.isFalse(yield* each.forgotten("conv-2"))
        // The mapping is kept: without it the `lacp-` id would open as a new, empty session.
        assert.deepStrictEqual(yield* each.conversationOf("lacp-a"), Option.some("conv-1"))
      }

      // An upsert, as an older lacp would do with a field it does not know, keeps the marker.
      const later = yield* store(dir)
      yield* later.upsert("conv-1", { promptIds: ["m-1"] })
      assert.isString((yield* stored(dir, "session-conv-1.json"))["deletedAt"])
      assert.isTrue(yield* (yield* store(dir)).forgotten("lacp-a"))
    })
  )

  live(
    "uses the conversation it is told of when the session's record was never written",
    Effect.gen(function*() {
      const dir = yield* home
      const ids = yield* store(dir)
      assert.deepStrictEqual(yield* ids.forget("lacp-unrecorded", Option.some("conv-9")), Option.some("conv-9"))
      assert.isTrue(yield* (yield* store(dir)).forgotten("conv-9"))
      // A session without a conversation is forgotten in its own process only, and leaves no file.
      assert.deepStrictEqual(yield* ids.forget("lacp-empty"), Option.none())
      assert.isTrue(yield* ids.forgotten("lacp-empty"))
      assert.isFalse(yield* (yield* store(dir)).forgotten("lacp-empty"))
      assert.deepStrictEqual(yield* files(dir), ["session-conv-9.json"])
    })
  )
})
