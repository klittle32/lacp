/**
 * ACP v2 `session/fork`: a new session on a copy Letta makes of the source's
 * conversation, at its head only.
 *
 * The child has an id and a record of its own, takes a prompt straight after
 * the response (T3 Code sends no resume) and resumes with the copied history
 * (Zed does), in this lacp and a later one. The source is never changed, a
 * cut point is refused, and a fork that fails leaves no session behind.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  pipe,
  Record as Rec,
  Ref,
  Schema,
  type Scope
} from "effect"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import {
  allowOnce,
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

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const home = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "lacp-fork-" }))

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

const fork = (client: TestClient, sessionId: string, extra: Record<string, unknown> = {}) =>
  client.request("session/fork", { sessionId, cwd: "/work", ...extra })

const resume = (client: TestClient, sessionId: string) => client.request("session/resume", { sessionId, cwd: "/work" })

/** Resumes with a replay and returns the updates sent meanwhile, without the commands. */
const replayed = Effect.fnUntraced(function*(client: TestClient, sessionId: string) {
  const from = (yield* client.updates).length
  const reply = yield* client.request("session/resume", { sessionId, cwd: "/work", replayFrom: { type: "start" } })
  assert.isUndefined(reply.error)
  // A session's commands follow its setup after a moment, whenever that falls: they are not history.
  return Arr.filter((yield* client.updates).slice(from), (u) => u.sessionUpdate !== "available_commands_update")
})

/** The stored rows of one finished exchange, as Letta keeps them: the user row's `otid` is lacp's message id. */
const exchange = (n: number, said: string, answer: string) => [
  { message_type: "user_message", id: `u${n}`, otid: `prompt-${n}`, content: said },
  { message_type: "assistant_message", id: `a${n}`, content: answer }
]

/** A new session with one finished turn, so it has a Letta conversation, which holds one exchange. */
const prompted = Effect.fnUntraced(function*(fake: Fake.FakeLetta, client: TestClient, value: string) {
  const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
  const from = (yield* client.updates).length
  yield* client.request("session/prompt", { sessionId, prompt: text(value) })
  const conversation = yield* fake.conversation
  yield* fake.emit(Fake.turnFinished(conversation))
  yield* client.update(idle, from)
  yield* fake.store(conversation, exchange(1, value, `Answer to ${value}`))
  return { sessionId, conversation }
})

/** A new session whose first turn is still running. */
const running = Effect.fnUntraced(function*(fake: Fake.FakeLetta, client: TestClient, value: string) {
  const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
  yield* client.request("session/prompt", { sessionId, prompt: text(value) })
  yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === value)
  return { sessionId, conversation: yield* fake.conversation }
})

/** The conversation Letta made for the last fork. */
const lastFork = (fake: Fake.FakeLetta) => Effect.map(fake.forks, (all) => Option.getOrThrow(Arr.last(all)))

/** The prompts Letta was sent, with the conversation each went to. */
const prompts = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) =>
      Arr.map(Arr.filter(all as Array<any>, isInput), (c) => ({
        conversation: c.runtime.conversation_id as string,
        text: c.payload.messages[0].content as string,
        id: c.payload.messages[0].client_message_id as string
      }))
    )
  )

/** The text a replay rebuilt, one entry per chunk. */
const chunks = (updates: ReadonlyArray<any>) =>
  Arr.flatMap(updates, (u) =>
    u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"
      ? [{ kind: u.sessionUpdate as string, messageId: u.messageId as string, text: u.content.text as string }]
      : [])

/** The current value of one of the config options a reply carries. */
const shown = (reply: { readonly result?: any }, configId: string): unknown =>
  pipe(
    reply.result.configOptions as Array<any>,
    Arr.findFirst((o) => o.configId === configId),
    Option.map((o) => o.currentValue),
    Option.getOrUndefined
  )

/** Waits until `check` holds. */
const until = (check: Effect.Effect<boolean>): Effect.Effect<void> =>
  Effect.flatMap(check, (ok) => ok ? Effect.void : Effect.sleep("5 millis").pipe(Effect.andThen(until(check))))

const approval = (conversation: string, requestId: string) => ({
  type: "control_request",
  request_id: requestId,
  runtime: Fake.runtime(conversation),
  request: {
    subtype: "can_use_tool",
    tool_name: "Bash",
    input: { command: "npm test", description: "Run tests" },
    tool_call_id: `call-${requestId}`,
    permission_suggestions: [],
    blocked_path: null
  }
})

const live = <A, E>(
  name: string,
  body: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>
) => it.live(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

describe("session/fork is advertised to v2 clients only", () => {
  live(
    "v2 advertises `session.fork`, and nothing about cursors",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: yield* home, cwd: "/work" }
      })
      const reply = yield* client.request("initialize", initializeHybrid)
      assert.deepStrictEqual(reply.result.capabilities.session.fork, {})
      const { sessionId } = yield* prompted(fake, client, "hello")
      assert.match((yield* fork(client, sessionId)).result.sessionId, /^lacp-/)
      // No cursor is ever announced, so a head fork is the only request a client can make.
      assert.deepStrictEqual(Arr.filter(yield* client.updates, (u) => u.sessionUpdate === "cursor_update"), [])
    })
  )

  live(
    "v1 advertises nothing new and has no `session/fork`",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const fresh = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: dir, cwd: "/work" }
      })
      const told = yield* fresh.request("initialize", initializeV1)
      assert.deepStrictEqual(told.result.agentCapabilities, {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} }
      })
      assert.strictEqual((yield* fork(fresh, "conv-a")).error?.code, METHOD_NOT_FOUND)
      assert.deepStrictEqual(yield* fake.forks, [])
      assert.deepStrictEqual(yield* files(dir), [])
    })
  )
})

describe("forking a session at its head", () => {
  live(
    "makes a session of its own on Letta's copy, which takes a prompt at once; the two then diverge",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const before = (yield* client.updates).length

      const forked = yield* fork(client, source.sessionId)
      const childId = forked.result.sessionId as string
      assert.match(childId, /^lacp-/)
      assert.notStrictEqual(childId, source.sessionId)
      assert.isArray(forked.result.configOptions)
      assert.isArray(forked.result.availableCommands)

      // One command copied the conversation: the head, so no body and no cut point.
      const [command, ...more] = yield* sent(fake, "conversation_fork")
      assert.deepStrictEqual(more, [])
      assert.strictEqual(command.conversation_id, source.conversation)
      assert.isUndefined(command.body)
      const made = yield* lastFork(fake)
      assert.strictEqual(made.from, source.conversation)
      assert.notStrictEqual(made.id, source.conversation)

      // The response carries no history, and the fork replayed none.
      assert.deepStrictEqual(chunks((yield* client.updates).slice(before)), [])

      // The child's record: its conversation, and where it came from.
      assert.deepStrictEqual(yield* stored(dir, `session-${childId}.json`), {
        version: 1,
        sessionId: childId,
        conversationId: made.id,
        parentSessionId: source.sessionId
      })
      // The source's record is as it was.
      assert.deepStrictEqual(yield* stored(dir, `session-${source.sessionId}.json`), {
        version: 1,
        sessionId: source.sessionId,
        conversationId: source.conversation
      })

      // No resume: the child's runtime is running, and its prompt goes to its own conversation.
      assert.strictEqual(yield* fake.runtimes, 2)
      const mark = (yield* client.updates).length
      const receipt = yield* client.request("session/prompt", { sessionId: childId, prompt: text("the other way") })
      assert.isString(receipt.result.messageId)
      yield* fake.emit(
        Fake.delta(made.id, { message_type: "assistant_message", id: "child-a", content: "Going the other way" })
      )
      yield* fake.emit(Fake.turnFinished(made.id))
      yield* client.update(idle, mark)
      // Everything the child's turn sent carries the child's id (see the next test).

      yield* client.request("session/prompt", { sessionId: source.sessionId, prompt: text("straight on") })
      yield* fake.emit(Fake.turnFinished(source.conversation))
      assert.deepStrictEqual(Arr.map(yield* prompts(fake), (p) => [p.conversation, p.text]), [
        [source.conversation, "start here"],
        [made.id, "the other way"],
        [source.conversation, "straight on"]
      ])
    })
  )

  live(
    "the child's updates carry the child's session id, and the source's its own",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)

      const said = client.next((m) =>
        m.method === "session/update" && m.params.update.sessionUpdate === "agent_message_chunk"
      )
      const childSaid = yield* said.pipe(Effect.forkChild)
      yield* client.request("session/prompt", { sessionId: childId, prompt: text("child") })
      yield* fake.emit(Fake.delta(made.id, { message_type: "assistant_message", id: "c1", content: "From the child" }))
      const fromChild = yield* Fiber.join(childSaid)
      assert.strictEqual(fromChild.params.sessionId, childId)
      assert.strictEqual(fromChild.params.update.content.text, "From the child")
      yield* fake.emit(Fake.turnFinished(made.id))

      const sourceSaid = yield* said.pipe(Effect.forkChild)
      yield* client.request("session/prompt", { sessionId: source.sessionId, prompt: text("source") })
      yield* fake.emit(
        Fake.delta(source.conversation, { message_type: "assistant_message", id: "s1", content: "From the source" })
      )
      const fromSource = yield* Fiber.join(sourceSaid)
      assert.strictEqual(fromSource.params.sessionId, source.sessionId)
      assert.strictEqual(fromSource.params.update.content.text, "From the source")
    })
  )

  live(
    "the child is listed, and resumes with the source's history, in this lacp and a later one",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)
      yield* lettaLists(fake, [made.id, source.conversation])
      const history = [
        { kind: "user_message_chunk", messageId: "prompt-1", text: "start here" },
        { kind: "agent_message_chunk", text: "Answer to start here" }
      ]
      const check = Effect.fnUntraced(function*(each: TestClient) {
        // Each conversation under its session's id, not its own.
        assert.deepStrictEqual(yield* listed(each), [childId, source.sessionId])
        const updates = yield* replayed(each, childId)
        const rebuilt = chunks(updates)
        // Letta gives a copied row a new id and keeps the user row's `otid`, which is lacp's message id.
        assert.deepStrictEqual(Arr.map(rebuilt, ({ kind, text }) => ({ kind, text })), [
          { kind: "user_message_chunk", text: "start here" },
          { kind: "agent_message_chunk", text: "Answer to start here" }
        ])
        assert.strictEqual(rebuilt[0]?.messageId, history[0]?.messageId)
        assert.strictEqual(rebuilt[1]?.messageId, `${made.id}-row-2`)
        assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "replay_complete").length, 1)
        // The child reads its own conversation, never the source's.
        const read = Arr.map(yield* sent(fake, "conversation_messages_list"), (c) => c.conversation_id as string)
        assert.notInclude(read, source.conversation)
        assert.include(read, made.id)
      })
      // Zed's flow: the child is open already, and is resumed with a replay.
      yield* check(client)
      assert.strictEqual(
        (yield* client.request("session/prompt", { sessionId: childId, prompt: text("after the replay") })).error,
        undefined
      )
      yield* fake.emit(Fake.turnFinished(made.id))

      // A later lacp has only the files: the child's record names its conversation.
      const later = yield* lacp(fake, dir)
      yield* check(later)
      assert.strictEqual((yield* sent(fake, "runtime_start")).at(-1)?.conversation_id, made.id)
      assert.isString(
        (yield* later.request("session/prompt", { sessionId: childId, prompt: text("still mine") })).result.messageId
      )
      assert.deepStrictEqual(Option.getOrThrow(Arr.last(yield* prompts(fake))).conversation, made.id)
      // The source is unchanged in Letta and resumes as before.
      assert.deepStrictEqual(yield* fake.stored(source.conversation), exchange(1, "start here", "Answer to start here"))
      assert.deepStrictEqual(
        Arr.map(chunks(yield* replayed(later, source.sessionId)), (c) => c.messageId),
        ["prompt-1", "a1"]
      )
    })
  )

  live(
    "a source that is closed, or named by its conversation's own id, is forked from what Letta stored",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      yield* client.request("session/close", { sessionId: source.sessionId })
      assert.strictEqual(yield* fake.runtimes, 0)

      const first = (yield* fork(client, source.sessionId)).result.sessionId as string
      assert.strictEqual((yield* lastFork(fake)).from, source.conversation)
      // The source was not opened to be forked.
      assert.strictEqual(yield* fake.runtimes, 1)
      assert.strictEqual((yield* stored(dir, `session-${first}.json`))["parentSessionId"], source.sessionId)

      // A conversation lacp never opened (`conv-a`, listed by Letta).
      const second = (yield* fork(client, "conv-a")).result.sessionId as string
      assert.strictEqual((yield* lastFork(fake)).from, "conv-a")
      assert.strictEqual((yield* stored(dir, `session-${second}.json`))["parentSessionId"], "conv-a")
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: second, prompt: text("go") })).result.messageId
      )
    })
  )

  live(
    "a child can be forked and deleted like any session, and deleting it or its parent leaves the other",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const child = yield* lastFork(fake)
      const grandchildId = (yield* fork(client, childId)).result.sessionId as string
      const grandchild = yield* lastFork(fake)
      assert.strictEqual(grandchild.from, child.id)
      assert.deepStrictEqual(yield* stored(dir, `session-${grandchildId}.json`), {
        version: 1,
        sessionId: grandchildId,
        conversationId: grandchild.id,
        parentSessionId: childId
      })
      // The copy of a copy still holds the first exchange.
      assert.deepStrictEqual(
        Arr.map(chunks(yield* replayed(client, grandchildId)), (c) => c.text),
        ["start here", "Answer to start here"]
      )
      yield* lettaLists(fake, [grandchild.id, child.id, source.conversation])
      assert.deepStrictEqual(yield* listed(client), [grandchildId, childId, source.sessionId])

      assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: childId })).result, {})
      assert.deepStrictEqual(yield* listed(client), [grandchildId, source.sessionId])
      assert.strictEqual((yield* resume(client, childId)).error?.code, NOT_FOUND)
      assert.strictEqual((yield* fork(client, childId)).error?.code, NOT_FOUND)
      // Its parent and its child still take prompts.
      for (const sessionId of [source.sessionId, grandchildId]) {
        assert.isString((yield* client.request("session/prompt", { sessionId, prompt: text("go") })).result.messageId)
      }
      yield* fake.emit(Fake.turnFinished(source.conversation))
      yield* fake.emit(Fake.turnFinished(grandchild.id))

      assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: source.sessionId })).result, {})
      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual(yield* listed(later), [grandchildId])
      assert.isDefined((yield* resume(later, grandchildId)).result)
      // Nothing was deleted in Letta.
      const kinds = Arr.map(yield* Ref.get(fake.commands), (c) => c.type as string)
      assert.deepStrictEqual(Arr.filter(kinds, (kind) => /delete|archive|remove/.test(kind)), [])
    })
  )

  live(
    "the child starts in the source's permission mode and keeps its model settings",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      const set = (configId: string, value: string) =>
        client.request("session/set_config_option", { sessionId: source.sessionId, configId, type: "id", value })
      assert.isUndefined((yield* set("mode", "standard")).error)
      assert.isUndefined((yield* set("reasoning_effort", "high")).error)

      const forked = yield* fork(client, source.sessionId)
      const made = yield* lastFork(fake)
      const started = Option.getOrThrow(Arr.last(yield* sent(fake, "runtime_start")))
      assert.strictEqual(started.conversation_id, made.id)
      // A fork must not be freer than its source: Letta's default for a new runtime is not asked for.
      assert.strictEqual(started.mode, "standard")
      assert.strictEqual(shown(forked, "mode"), "standard")
      assert.strictEqual(shown(forked, "reasoning_effort"), "high")
    })
  )

  live(
    "a fork of a compacted conversation begins at the summary Letta kept, and its replay says so",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      // What the local backend keeps after a compaction: the summary row first, then what is still in context.
      yield* fake.store(source.conversation, [
        { message_type: "summary_message", id: "ui-msg-6", summary: "What came before" },
        ...exchange(2, "and then", "Answer to and then")
      ])
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)
      const updates = yield* replayed(client, childId)
      // The copied row has a new id, so the replayed compaction is the child's own.
      assert.deepStrictEqual(updates[0], {
        sessionUpdate: "compaction_update",
        compactionId: `compaction-${made.id}-row-1`,
        status: "completed",
        summary: [{ type: "text", text: "What came before" }]
      })
      assert.deepStrictEqual(Arr.map(chunks(updates), (c) => c.text), ["and then", "Answer to and then"])
      const marker = Option.getOrThrow(Arr.findFirstIndex(updates, (u) => u.sessionUpdate === "replay_complete"))
      // T3 Code is told as a finished tool call (its quirk); any other v2 client gets the notice.
      assert.strictEqual(updates[marker + 1]?.title, "Earlier messages are not shown")
    })
  )

  live(
    "an idempotency key of the source is a new prompt in the child",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      const keyed = (sessionId: string) =>
        client.request("session/prompt", { sessionId, prompt: text("once"), idempotencyKey: "key-1" })
      const first = (yield* keyed(source.sessionId)).result.messageId as string
      yield* fake.emit(Fake.turnFinished(source.conversation))
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)

      const inChild = (yield* keyed(childId)).result.messageId as string
      // Letta's record of the source's prompt ids is not copied, so the child must not send one again.
      assert.notStrictEqual(inChild, first)
      const once = Arr.filter(yield* prompts(fake), (p) => p.text === "once")
      assert.deepStrictEqual(Arr.map(once, (p) => [p.conversation, p.id]), [
        [source.conversation, first],
        [made.id, inChild]
      ])
      // A retry in the source is still a retry.
      assert.strictEqual((yield* keyed(source.sessionId)).result.messageId, first)
      assert.strictEqual(Arr.filter(yield* prompts(fake), (p) => p.text === "once").length, 2)
    })
  )
})

describe("the requests clients send", () => {
  live(
    "T3 Code's request (the alpha.3 shape) forks, and the child is prompted with no resume",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      const forked = yield* client.request("session/fork", {
        sessionId: source.sessionId,
        cwd: "/work",
        mcpServers: [],
        additionalDirectories: [],
        _meta: { t3: true }
      })
      assert.isUndefined(forked.error)
      const childId = forked.result.sessionId as string
      // What T3 Code reads from the reply.
      assert.isString(childId)
      assert.isArray(forked.result.configOptions)
      const made = yield* lastFork(fake)
      const mark = (yield* client.updates).length
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: childId, prompt: text("go on") })).result.messageId
      )
      yield* fake.emit(Fake.delta(made.id, { message_type: "assistant_message", id: "c1", content: "On it" }))
      yield* fake.emit(Fake.turnFinished(made.id))
      yield* client.update(idle, mark)
      // The recorded updates trail the messages by a step; a round trip lets them catch up.
      yield* client.dispatched
      const turn = (yield* client.updates).slice(mark)
      assert.deepStrictEqual(
        Arr.map(Arr.filter(turn, (u) => u.sessionUpdate === "state_update"), (u) => u.state),
        ["running", "idle"]
      )
      assert.isTrue(Arr.some(turn, (u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "On it"))
    })
  )

  live(
    "the beta.7 request forks the head when its optional fields are null or empty",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* prompted(fake, client, "start here")
      const forked = yield* client.request("session/fork", {
        sessionId: source.sessionId,
        cwd: "/work",
        cursorId: null,
        additionalDirectories: null,
        mcpServers: null,
        systemPrompt: null,
        configOptions: [],
        _meta: null
      })
      assert.match(forked.result.sessionId, /^lacp-/)
      assert.strictEqual((yield* lastFork(fake)).from, source.conversation)
      // Zed then resumes the child with a replay.
      assert.deepStrictEqual(
        Arr.map(chunks(yield* replayed(client, forked.result.sessionId)), (c) => c.text),
        ["start here", "Answer to start here"]
      )
    })
  )

  live(
    "a cut point is refused with -32602 and never served as a head fork",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const before = yield* files(dir)
      const cuts: ReadonlyArray<Record<string, unknown>> = [
        { cursorId: "cursor-1" },
        { cursorId: "" },
        { cursorId: 7 },
        // lacp's own message id, and Letta's row id: neither is a cursor lacp announced.
        { cursorId: "prompt-1" },
        { cursorId: "u1" },
        { messageId: "prompt-1" },
        { cursor: { id: "cursor-1" } },
        { position: 1 }
      ]
      for (const cut of cuts) {
        const refused = yield* fork(client, source.sessionId, cut)
        assert.strictEqual(refused.error?.code, INVALID_PARAMS, Arr.join(Rec.keys(cut), ","))
      }
      // Without a session id or a directory there is nothing to fork either.
      assert.strictEqual((yield* client.request("session/fork", { cwd: "/work" })).error?.code, INVALID_PARAMS)
      assert.strictEqual(
        (yield* client.request("session/fork", { sessionId: source.sessionId })).error?.code,
        INVALID_PARAMS
      )
      assert.deepStrictEqual(yield* fake.forks, [])
      assert.deepStrictEqual(yield* files(dir), before)
      assert.strictEqual(yield* fake.runtimes, 1)
    })
  )
})

describe("forking what is not there", () => {
  live(
    "an unknown, deleted or closed-and-unknown source is -32002, and Letta is asked to copy nothing",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const gone = yield* prompted(fake, client, "forget me")
      assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: gone.sessionId })).result, {})
      // Closed without ever having a prompt: lacp has nothing under that id.
      const empty = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      yield* client.request("session/close", { sessionId: empty })
      const before = yield* files(dir)

      for (
        const sessionId of [
          // A conversation Letta does not have.
          "missing",
          // An id of lacp's that no lacp issued.
          "lacp-00000000-0000-4000-8000-000000000000",
          // Deleted: under its own id and under its conversation's.
          gone.sessionId,
          gone.conversation,
          empty
        ]
      ) {
        const refused = yield* fork(client, sessionId)
        assert.strictEqual(refused.error?.code, NOT_FOUND, sessionId)
      }
      assert.deepStrictEqual(yield* fake.forks, [])
      assert.deepStrictEqual(yield* sent(fake, "conversation_fork"), [])
      assert.deepStrictEqual(yield* files(dir), before)
      assert.strictEqual(yield* fake.runtimes, 0)
    })
  )
})

describe("forking a session that never had a prompt", () => {
  live(
    "gives a new empty session with the source's choices; nothing is copied or created in Letta",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const sourceId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      assert.isUndefined(
        (yield* client.request("session/set_config_option", {
          sessionId: sourceId,
          configId: "mode",
          type: "id",
          value: "standard"
        })).error
      )
      const forked = yield* fork(client, sourceId)
      const childId = forked.result.sessionId as string
      assert.match(childId, /^lacp-/)
      assert.notStrictEqual(childId, sourceId)
      assert.strictEqual(shown(forked, "mode"), "standard")
      // There is no conversation to copy, and none is made until a prompt.
      assert.deepStrictEqual(yield* sent(fake, "conversation_fork"), [])
      assert.deepStrictEqual(yield* sent(fake, "runtime_start"), [])
      assert.deepStrictEqual(yield* stored(dir, `session-${childId}.json`), {
        version: 1,
        sessionId: childId,
        parentSessionId: sourceId
      })
      // An empty history replays as nothing but its end.
      assert.deepStrictEqual(
        Arr.map(yield* replayed(client, childId), (u) => u.sessionUpdate),
        ["replay_complete", "state_update"]
      )

      // Each then gets a conversation of its own with its first prompt.
      yield* client.request("session/prompt", { sessionId: childId, prompt: text("child first") })
      const childConversation = yield* fake.conversation
      assert.strictEqual(Option.getOrThrow(Arr.last(yield* sent(fake, "runtime_start"))).mode, "standard")
      yield* fake.emit(Fake.turnFinished(childConversation))
      yield* client.request("session/prompt", { sessionId: sourceId, prompt: text("source first") })
      const sourceConversation = yield* fake.conversation
      assert.notStrictEqual(sourceConversation, childConversation)
      assert.deepStrictEqual(yield* stored(dir, `session-${childId}.json`), {
        version: 1,
        sessionId: childId,
        conversationId: childConversation,
        parentSessionId: sourceId
      })
      // Deleting an empty child leaves no file behind.
      const other = (yield* fork(client, (yield* client.request("session/new", { cwd: "/work" })).result.sessionId))
        .result.sessionId as string
      assert.include(yield* files(dir), `session-${other}.json`)
      assert.deepStrictEqual((yield* client.request("session/delete", { sessionId: other })).result, {})
      assert.notInclude(yield* files(dir), `session-${other}.json`)
    })
  )

  live(
    "a fork that arrives while the first prompt creates the conversation is a fork of that conversation",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const sourceId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const creating = yield* fake.gate("runtime_start")
      const prompting = yield* client.start("session/prompt", { sessionId: sourceId, prompt: text("first") })
      yield* creating.entered
      const forking = yield* client.start("session/fork", { sessionId: sourceId, cwd: "/work" })
      yield* client.dispatched
      assert.deepStrictEqual(yield* fake.forks, [])
      yield* creating.open
      assert.isString((yield* prompting.response).result.messageId)
      assert.match((yield* forking.response).result.sessionId, /^lacp-/)
      assert.strictEqual((yield* lastFork(fake)).from, yield* fake.conversation)
    })
  )
})

describe("forking a session that is busy", () => {
  live(
    "during a running turn: the fork does not wait, the turn goes on, and the child starts idle",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const source = yield* running(fake, client, "work on it")
      const held = yield* client.start("session/prompt", { sessionId: source.sessionId, prompt: text("and then") })
      yield* client.dispatched
      const before = (yield* Ref.get(fake.commands)).length

      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)
      // The source's turn was not cancelled, and its held prompt was not answered or copied.
      const since = Arr.map((yield* Ref.get(fake.commands)).slice(before), (c) => c.type as string)
      assert.notInclude(since, "abort_message")
      assert.deepStrictEqual(Arr.filter(yield* client.updates, idle), [])
      assert.deepStrictEqual(Arr.map(yield* prompts(fake), (p) => p.text), ["work on it"])

      // The child has no turn: its snapshot is idle, and its prompt starts at once.
      const snapshot = Arr.filter(yield* replayed(client, childId), (u) => u.sessionUpdate === "state_update")
      assert.deepStrictEqual(Arr.map(snapshot, (u) => u.state), ["idle"])
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: childId, prompt: text("child") })).result.messageId
      )
      assert.deepStrictEqual(Arr.map(yield* prompts(fake), (p) => [p.conversation, p.text]), [
        [source.conversation, "work on it"],
        [made.id, "child"]
      ])

      // The source's turn ends as it would have, and its held prompt runs in the source.
      yield* fake.emit(Fake.turnFinished(source.conversation))
      assert.isString((yield* held.response).result.messageId)
      assert.deepStrictEqual(Option.getOrThrow(Arr.last(yield* prompts(fake))), {
        conversation: source.conversation,
        text: "and then",
        id: (yield* held.response).result.messageId
      })
    })
  )

  live(
    "during a pending approval: the request stays the source's, and the child inherits none",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      yield* client.setPermissionPolicy(unanswered)
      const source = yield* running(fake, client, "edit it")
      yield* fake.emit(approval(source.conversation, "perm-1"))
      yield* until(Effect.map(client.agentRequests, (all) => all.length > 0))
      const [asked] = yield* client.agentRequests
      assert.strictEqual(asked?.params.sessionId, source.sessionId)
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action")

      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const made = yield* lastFork(fake)
      // The child waits for nothing: no request of its own, and an idle snapshot.
      const snapshot = Arr.filter(yield* replayed(client, childId), (u) => u.sessionUpdate === "state_update")
      assert.deepStrictEqual(Arr.map(snapshot, (u) => u.state), ["idle"])
      assert.strictEqual((yield* client.agentRequests).length, 1)
      // The source's request was not withdrawn or answered for the client.
      assert.deepStrictEqual(yield* client.agentNotifications, [])
      assert.deepStrictEqual(Arr.filter(yield* sent(fake, "input"), (c) => c.payload.kind === "approval_response"), [])

      // The child takes a prompt while the source still waits.
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: childId, prompt: text("child") })).result.messageId
      )
      assert.strictEqual(Option.getOrThrow(Arr.last(yield* prompts(fake))).conversation, made.id)

      // The client's answer still goes to the source's runtime.
      yield* client.respond(asked?.id, allowOnce(asked?.params))
      const answer: any = yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")
      assert.strictEqual(answer.runtime.conversation_id, source.conversation)
      assert.strictEqual(yield* fake.runtimes, 2)
    })
  )
})

describe("a fork that does not finish", () => {
  live(
    "Letta forked but the child's runtime did not start: no session is left, listed or recorded",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const before = yield* files(dir)
      yield* fake.on("runtime_start", (command: any) =>
        command.conversation_id === source.conversation
          ? {
            success: true,
            runtime: { agent_id: Fake.AGENT_ID, conversation_id: source.conversation },
            conversation: { id: source.conversation, agent_id: Fake.AGENT_ID }
          }
          : { success: false, runtime: null, error: "the runtime did not start" })

      const failed = yield* fork(client, source.sessionId)
      assert.strictEqual(failed.error?.code, INTERNAL_ERROR)
      const made = yield* lastFork(fake)
      // Letta lists the copy it made. lacp does not: it is not a session anyone was given.
      yield* lettaLists(fake, [made.id, source.conversation])
      assert.deepStrictEqual(yield* listed(client), [source.sessionId])
      assert.strictEqual((yield* resume(client, made.id)).error?.code, NOT_FOUND)
      assert.strictEqual(yield* fake.runtimes, 1)
      // No record of a child; the copy is marked forgotten, as a deleted session's conversation is.
      const after = yield* files(dir)
      assert.deepStrictEqual(Arr.filter(after, (name) => !Arr.contains(before, name)), [`session-${made.id}.json`])
      assert.isString((yield* stored(dir, `session-${made.id}.json`))["deletedAt"])
      // Nothing was deleted in Letta, and the source still works.
      const kinds = Arr.map(yield* Ref.get(fake.commands), (c) => c.type as string)
      assert.deepStrictEqual(Arr.filter(kinds, (kind) => /delete|archive|remove/.test(kind)), [])
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: source.sessionId, prompt: text("still here") }))
          .result.messageId
      )
      // A later lacp does not list the copy either, and a new fork works once Letta does.
      const later = yield* lacp(fake, dir)
      assert.deepStrictEqual(yield* listed(later), [source.sessionId])
    })
  )

  live(
    "Letta did not fork: the error is reported and nothing is left",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const before = yield* files(dir)
      yield* fake.on("conversation_fork", () => ({ success: false, error: "fork is unavailable" }))
      const failed = yield* fork(client, source.sessionId)
      assert.strictEqual(failed.error?.code, INTERNAL_ERROR)
      assert.match(failed.error?.message ?? "", /fork is unavailable/)
      // An answer without a conversation is no fork either.
      yield* fake.on("conversation_fork", () => ({ success: true }))
      assert.strictEqual((yield* fork(client, source.sessionId)).error?.code, INTERNAL_ERROR)
      assert.deepStrictEqual(yield* files(dir), before)
      assert.strictEqual(yield* fake.runtimes, 1)
      assert.deepStrictEqual(yield* sent(fake, "runtime_start").pipe(Effect.map((all) => all.length)), 1)
    })
  )

  live(
    "cancelled while the child's runtime starts: -32800, and the copy is not a session",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")
      const starting = yield* fake.gate("runtime_start")
      const forking = yield* client.start("session/fork", { sessionId: source.sessionId, cwd: "/work" })
      yield* starting.entered
      yield* client.notify("$/cancel_request", { requestId: forking.id })
      assert.strictEqual((yield* forking.response).error?.code, REQUEST_CANCELLED)
      yield* starting.open

      const made = yield* lastFork(fake)
      yield* lettaLists(fake, [made.id, source.conversation])
      yield* until(Effect.map(listed(client), (ids) => ids.length === 1))
      assert.deepStrictEqual(yield* listed(client), [source.sessionId])
      assert.strictEqual(yield* fake.runtimes, 1)
      assert.deepStrictEqual(
        Arr.filter(yield* files(dir), (name) => name !== `session-${made.id}.json`),
        [`conversation-${source.conversation}.json`, `session-${source.sessionId}.json`]
      )
    })
  )

  live(
    "the records cannot be written: the child still works in this lacp, and a failed fork lists under its own id",
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dir = yield* home
      // A file where the directory would be: nothing can be created under it.
      yield* fs.makeDirectory(path.join(dir, ".letta"))
      yield* fs.writeFileString(path.join(dir, ".letta", "lacp"), "in the way")
      const client = yield* lacp(fake, dir)
      const source = yield* prompted(fake, client, "start here")

      // The store never fails a session: the child is this process's, and prompts.
      const childId = (yield* fork(client, source.sessionId)).result.sessionId as string
      const child = yield* lastFork(fake)
      assert.isString(
        (yield* client.request("session/prompt", { sessionId: childId, prompt: text("go") })).result.messageId
      )
      yield* lettaLists(fake, [child.id, source.conversation])
      assert.deepStrictEqual(yield* listed(client), [childId, source.sessionId])

      // A fork that fails after Letta copied cannot be hidden without a file. It is then a
      // conversation like any other: listed under its own id, and it opens.
      yield* fake.on(
        "runtime_start",
        (command: any) =>
          Effect.map(
            fake.forks,
            (forks) =>
              Arr.some(forks, (f) => f.id === command.conversation_id) && command.conversation_id !== child.id &&
                !opens.allowed
                ? { success: false, runtime: null, error: "the runtime did not start" }
                : {
                  success: true,
                  runtime: { agent_id: Fake.AGENT_ID, conversation_id: command.conversation_id },
                  conversation: { id: command.conversation_id, agent_id: Fake.AGENT_ID }
                }
          )
      )
      const opens = { allowed: false }
      assert.strictEqual((yield* fork(client, source.sessionId)).error?.code, INTERNAL_ERROR)
      const orphan = yield* lastFork(fake)
      yield* lettaLists(fake, [orphan.id, child.id, source.conversation])
      assert.deepStrictEqual(yield* listed(client), [orphan.id, childId, source.sessionId])
      opens.allowed = true
      assert.isDefined((yield* resume(client, orphan.id)).result)
    })
  )
})
