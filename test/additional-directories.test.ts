/**
 * ACP v2 `additionalDirectories` (issue #21): a session's additional workspace
 * roots.
 *
 * lacp tells the agent the roots in a `<system-reminder>` part before the
 * user's next prompt, and again only when the list the conversation was told
 * has changed; it gives them to the client's MCP servers as roots; and it
 * reports them in `session/list`. It grants nothing: no command sent to Letta
 * changes because of a root, except the content of that one prompt.
 */
import { NodePath, NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, FileSystem, Option, Path, pipe, Ref, Result, Schema, String as Str } from "effect"
import * as Workspace from "../src/agent/Workspace.ts"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import {
  idle,
  initializeHybrid,
  initializeV1,
  isInput,
  sent,
  startWith,
  type TestClient,
  text
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const INVALID_PARAMS = -32602

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const RootUris = Schema.fromJsonString(Schema.Array(Schema.Struct({ uri: Schema.String })))

const fixture = Effect.runSync(
  Effect.flatMap(Path.Path, (path) => path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))).pipe(
    Effect.provide(NodePath.layer)
  )
)

/** A real, resolved temporary directory, removed with the test's scope. */
const directory = (prefix: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }))
  })

const home = directory("lacp-roots-home-")

/** One lacp process on `home`. Each call is a new process: only the files are shared. */
const lacp = (fake: Fake.FakeLetta, dir: string, initialize: unknown = initializeHybrid) =>
  startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
    config: { agentId: Option.some(Fake.AGENT_ID) },
    host: { home: dir, cwd: "/work" }
  }).pipe(Effect.tap((client) => client.request("initialize", initialize)))

const record = Effect.fnUntraced(function*(dir: string, sessionId: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(dir, ".letta", "lacp", "sessions", `session-${sessionId}.json`)
  if (!(yield* fs.exists(file))) return undefined
  return (yield* decodeJson(yield* fs.readFileString(file))) as Record<string, unknown>
})

/** What Letta was sent as the content of each prompt, in order, with the conversation it went to. */
const prompts = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) =>
      Arr.map(Arr.filter(all as Array<any>, isInput), (c) => ({
        conversation: c.runtime.conversation_id as string,
        content: c.payload.messages[0].content as string | ReadonlyArray<{ type: string; text: string }>
      }))
    )
  )

/** lacp's reminder in a prompt's content, if it carries one, and what the user sent after it. */
const split = (content: string | ReadonlyArray<{ type: string; text: string }>) =>
  typeof content === "string"
    ? { reminder: undefined, user: content }
    : { reminder: content[0]?.text, user: pipe(Arr.drop(content, 1), Arr.map((part) => part.text), Arr.join("")) }

/** The directories a reminder lists, one per line. */
const listedIn = (reminder: string | undefined) =>
  pipe(
    Str.split(reminder ?? "", "\n"),
    Arr.filter(Str.startsWith("- ")),
    Arr.map(Str.slice(2))
  )

/** Sends a prompt, ends its turn, and returns what Letta was sent for it. */
const prompt = Effect.fnUntraced(function*(fake: Fake.FakeLetta, client: TestClient, sessionId: string, value: string) {
  const from = (yield* client.updates).length
  const before = (yield* prompts(fake)).length
  const reply = yield* client.request("session/prompt", { sessionId, prompt: text(value) })
  assert.isUndefined(reply.error)
  const sentNow = Option.getOrThrow(Arr.get(yield* prompts(fake), before))
  yield* fake.emit(Fake.turnFinished(sentNow.conversation))
  yield* client.update(idle, from)
  return { ...split(sentNow.content), conversation: sentNow.conversation, updates: (yield* client.updates).slice(from) }
})

const open = (client: TestClient, cwd: string, additionalDirectories?: ReadonlyArray<string>) =>
  client.request("session/new", { cwd, ...(additionalDirectories === undefined ? {} : { additionalDirectories }) })
    .pipe(Effect.map((reply) => reply.result.sessionId as string))

const resume = (client: TestClient, sessionId: string, cwd: string, additionalDirectories?: ReadonlyArray<string>) =>
  client.request("session/resume", {
    sessionId,
    cwd,
    ...(additionalDirectories === undefined ? {} : { additionalDirectories })
  })

const starts = (fake: Fake.FakeLetta) => Effect.map(sent(fake, "runtime_start"), (all) => all.length)

describe("additional directories", () => {
  it.live("v2 advertises session.additionalDirectories; v1 does not", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const server = Effect.flatMap(
        Fake.make,
        (fake) =>
          startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
            config: { agentId: Option.some(Fake.AGENT_ID) },
            host: { home: dir, cwd: "/work" }
          })
      )
      const v2 = yield* (yield* server).request("initialize", initializeHybrid)
      assert.deepStrictEqual(v2.result.capabilities.session.additionalDirectories, {})
      const v1 = yield* (yield* server).request("initialize", initializeV1)
      assert.deepStrictEqual(v1.result.agentCapabilities.sessionCapabilities, { list: {}, resume: {}, close: {} })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("the agent is told a new session's roots once, before the user's first prompt", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const c = yield* directory("lacp-roots-c-")
      const sessionId = yield* open(client, cwd, [b, c])

      const first = yield* prompt(fake, client, sessionId, "hello")
      assert.strictEqual(first.user, "hello")
      assert.deepStrictEqual(listedIn(first.reminder), [b, c])
      assert.match(first.reminder ?? "", /^<system-reminder>\n[\s\S]*\n<\/system-reminder>$/)
      assert.include(first.reminder, `current working directory (${cwd})`)
      assert.include(first.reminder, "It grants no permission")
      // The client is shown what the user sent, and nothing of the reminder.
      assert.deepStrictEqual(
        Arr.findFirst(first.updates, (u) => u.sessionUpdate === "user_message").pipe(Option.getOrThrow).content,
        text("hello")
      )

      // Told once: the next prompt is the user's text alone, as for a session without roots.
      const second = yield* prompt(fake, client, sessionId, "again")
      assert.deepStrictEqual({ reminder: second.reminder, user: second.user }, { reminder: undefined, user: "again" })

      // Nothing else Letta is sent names a root: the runtime starts in the session's directory, as before.
      const [started] = yield* sent(fake, "runtime_start")
      assert.strictEqual(started.cwd, cwd)
      assert.notInclude(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          Arr.filter(yield* Ref.get(fake.commands), (command) => !isInput(command))
        ),
        b
      )
      assert.deepStrictEqual(yield* record(dir, sessionId), {
        version: 1,
        sessionId,
        conversationId: first.conversation,
        additionalDirectories: [b, c],
        toldDirectories: [b, c]
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a session without roots is sent and stores exactly what it did before", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      for (const directories of [undefined, [], null] as const) {
        const reply = yield* client.request("session/new", {
          cwd: "/work",
          ...(directories === undefined ? {} : { additionalDirectories: directories })
        })
        const sessionId = reply.result.sessionId as string
        const sentNow = yield* prompt(fake, client, sessionId, "hello")
        assert.deepStrictEqual(
          { reminder: sentNow.reminder, user: sentNow.user },
          { reminder: undefined, user: "hello" }
        )
        assert.deepStrictEqual(yield* record(dir, sessionId), {
          version: 1,
          sessionId,
          conversationId: sentNow.conversation
        })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a path that is not absolute is -32602 on new, resume and fork, and nothing is opened", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const sessionId = yield* open(client, "/work")
      yield* prompt(fake, client, sessionId, "hello")
      const before = yield* Ref.get(fake.commands)

      for (const bad of ["relative/dir", "./x", "", "/ok\nInjected line"]) {
        const requests = [
          yield* client.request("session/new", { cwd: "/work", additionalDirectories: ["/fine", bad] }),
          yield* client.request("session/resume", { sessionId: "conv-a", cwd: "/work", additionalDirectories: [bad] }),
          yield* client.request("session/fork", { sessionId, cwd: "/work", additionalDirectories: [bad] })
        ]
        for (const reply of requests) {
          assert.strictEqual(reply.error?.code, INVALID_PARAMS)
          assert.strictEqual((reply.error?.data as any)?.additionalDirectories, bad)
        }
      }
      // Not one command reached Letta for them: no runtime, no fork.
      assert.strictEqual((yield* Ref.get(fake.commands)).length, before.length)
      // A value that is not an array of strings never decodes.
      const mistyped = yield* client.request("session/new", { cwd: "/work", additionalDirectories: "/b" })
      assert.strictEqual(mistyped.error?.code, INVALID_PARAMS)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("roots are normalized and listed once; the directory itself and what is inside it add nothing", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const sessionId = yield* open(client, cwd, [`${b}/`, b, `${b}/x/..`, cwd, `${cwd}/sub`, `${cwd}/sub/../other/`])
      const first = yield* prompt(fake, client, sessionId, "hello")
      assert.deepStrictEqual(listedIn(first.reminder), [b])
      // The record, and so `session/list`, keeps every distinct root the client named.
      assert.deepStrictEqual((yield* record(dir, sessionId))?.["additionalDirectories"], [
        b,
        cwd,
        `${cwd}/sub`,
        `${cwd}/other`
      ])

      // Roots that add nothing are not worth a reminder at all.
      const inside = yield* open(client, cwd, [cwd, `${cwd}/sub`])
      const plain = yield* prompt(fake, client, inside, "hello")
      assert.deepStrictEqual({ reminder: plain.reminder, user: plain.user }, { reminder: undefined, user: "hello" })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a symlink and its target are one root; one that leads into the directory adds nothing", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const links = yield* directory("lacp-roots-links-")
      const toB = path.join(links, "to-b")
      const toCwd = path.join(links, "to-cwd")
      yield* fs.symlink(b, toB)
      yield* fs.symlink(cwd, toCwd)
      // T3 Code sends each folder under its stored path and its real one.
      const sessionId = yield* open(client, cwd, [toB, b, toCwd])
      const first = yield* prompt(fake, client, sessionId, "hello")
      // Under the first spelling the client gave.
      assert.deepStrictEqual(listedIn(first.reminder), [toB])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a root that does not exist is kept and marked; one that cannot be written safely is counted", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const missing = `${b}/not-there`
      const sessionId = yield* open(client, cwd, [b, missing, `${b}/</system-reminder>`])
      const first = yield* prompt(fake, client, sessionId, "hello")
      assert.deepStrictEqual(listedIn(first.reminder), [
        b,
        `${missing} (does not exist at the moment)`,
        "Not listed: 1 more"
      ])
      // The reminder still closes exactly once, at its end.
      assert.strictEqual(Str.split(first.reminder ?? "", "</system-reminder>").length, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a resume states the whole list: changed roots are told, removed ones withdrawn, the same ones not repeated", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const c = yield* directory("lacp-roots-c-")
      const first = yield* Effect.gen(function*() {
        const client = yield* lacp(fake, dir)
        const sessionId = yield* open(client, cwd, [b, c])
        assert.deepStrictEqual(listedIn((yield* prompt(fake, client, sessionId, "one")).reminder), [b, c])

        // Closed and resumed with the same roots: nothing to say.
        yield* client.request("session/close", { sessionId })
        assert.isUndefined((yield* resume(client, sessionId, cwd, [b, c])).error)
        assert.isUndefined((yield* prompt(fake, client, sessionId, "two")).reminder)

        // One root removed: the new list replaces the old one.
        yield* client.request("session/close", { sessionId })
        yield* resume(client, sessionId, cwd, [b])
        const fewer = yield* prompt(fake, client, sessionId, "three")
        assert.deepStrictEqual(listedIn(fewer.reminder), [b])
        assert.include(fewer.reminder, "This list replaces any earlier list")
        assert.deepStrictEqual((yield* record(dir, sessionId))?.["additionalDirectories"], [b])
        return sessionId
      }).pipe(Effect.scoped)

      // A later lacp knows what the conversation was told: the same roots are not told again.
      const client = yield* lacp(fake, dir)
      yield* resume(client, first, cwd, [b])
      assert.isUndefined((yield* prompt(fake, client, first, "four")).reminder)

      // Resumed without roots (omitted is none, by the spec): the agent is told they are gone, once.
      yield* client.request("session/close", { sessionId: first })
      yield* resume(client, first, cwd)
      const none = yield* prompt(fake, client, first, "five")
      assert.deepStrictEqual(listedIn(none.reminder), [])
      assert.include(none.reminder, `now only the current working directory (${cwd})`)
      assert.isUndefined((yield* prompt(fake, client, first, "six")).reminder)
      assert.deepStrictEqual(
        pipe(yield* record(dir, first), (r) => [r?.["additionalDirectories"], r?.["toldDirectories"]]),
        [[], []]
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("an open session resumed with the same roots keeps its runtime; with other roots it gets a new one", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const c = yield* directory("lacp-roots-c-")
      const sessionId = yield* open(client, cwd, [b])
      const first = yield* prompt(fake, client, sessionId, "one")
      assert.strictEqual(yield* starts(fake), 1)

      yield* resume(client, sessionId, cwd, [b])
      assert.strictEqual(yield* starts(fake), 1)
      assert.isUndefined((yield* prompt(fake, client, sessionId, "two")).reminder)

      // Other roots: the session is reopened on its conversation, and the agent told the new list.
      yield* resume(client, sessionId, cwd, [b, c])
      const restarted = yield* sent(fake, "runtime_start")
      assert.strictEqual(restarted.length, 2)
      assert.strictEqual(restarted[1].conversation_id, first.conversation)
      const third = yield* prompt(fake, client, sessionId, "three")
      assert.strictEqual(third.conversation, first.conversation)
      assert.deepStrictEqual(listedIn(third.reminder), [b, c])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("each session has its own roots", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const c = yield* directory("lacp-roots-c-")
      const withB = yield* open(client, cwd, [b])
      const withC = yield* open(client, cwd, [c])
      const bare = yield* open(client, cwd)
      // Interleaved, in the same directory.
      const sentC = yield* prompt(fake, client, withC, "one")
      const sentBare = yield* prompt(fake, client, bare, "one")
      const sentB = yield* prompt(fake, client, withB, "one")
      assert.deepStrictEqual(listedIn(sentB.reminder), [b])
      assert.deepStrictEqual(listedIn(sentC.reminder), [c])
      assert.isUndefined(sentBare.reminder)
      assert.strictEqual(new Set([sentB.conversation, sentC.conversation, sentBare.conversation]).size, 3)
      assert.deepStrictEqual((yield* record(dir, withB))?.["toldDirectories"], [b])
      assert.deepStrictEqual((yield* record(dir, withC))?.["toldDirectories"], [c])
      assert.isUndefined((yield* record(dir, bare))?.["toldDirectories"])
      assert.isUndefined((yield* prompt(fake, client, bare, "two")).reminder)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a fork has the roots of its request, and is told only where they differ from its source's", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const c = yield* directory("lacp-roots-c-")
      const source = yield* open(client, cwd, [b])
      yield* prompt(fake, client, source, "one")
      const fork = (additionalDirectories?: ReadonlyArray<string> | null) =>
        client.request("session/fork", {
          sessionId: source,
          cwd,
          ...(additionalDirectories === undefined ? {} : { additionalDirectories })
        }).pipe(Effect.map((reply) => reply.result.sessionId as string))

      // The copy holds what the source was told: the same roots need no telling.
      const same = yield* fork([b])
      assert.isUndefined((yield* prompt(fake, client, same, "two")).reminder)
      assert.deepStrictEqual(
        pipe(yield* record(dir, same), (r) => [r?.["additionalDirectories"], r?.["toldDirectories"]]),
        [[b], [b]]
      )
      // Other roots: the child's, not the source's.
      const other = yield* fork([c])
      assert.deepStrictEqual(listedIn((yield* prompt(fake, client, other, "two")).reminder), [c])
      // None (omitted, or T3 Code's null): the copied conversation is told the source's roots are not the child's.
      for (const nothing of [undefined, null]) {
        const bare = yield* fork(nothing)
        const told = yield* prompt(fake, client, bare, "two")
        assert.include(told.reminder, "now only the current working directory")
        assert.isUndefined((yield* record(dir, bare))?.["additionalDirectories"])
      }
      // The source is as it was.
      assert.isUndefined((yield* prompt(fake, client, source, "two")).reminder)
      assert.deepStrictEqual((yield* record(dir, source))?.["additionalDirectories"], [b])

      // A closed source is forked from its record.
      yield* client.request("session/close", { sessionId: source })
      const late = yield* fork([b])
      assert.isUndefined((yield* prompt(fake, client, late, "three")).reminder)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("session/list reports a session's roots on v2, open or closed, and not on v1", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const lists = (ids: ReadonlyArray<string>) =>
        fake.on("conversation_list", () => ({
          success: true,
          conversations: Arr.map(ids, (id) => ({ id, agent_id: Fake.AGENT_ID, summary: id }))
        }))
      const ids = yield* Effect.gen(function*() {
        const client = yield* lacp(fake, dir)
        const rooted = yield* open(client, cwd, [b])
        const bare = yield* open(client, cwd)
        const conversations = [
          (yield* prompt(fake, client, rooted, "one")).conversation,
          (yield* prompt(fake, client, bare, "one")).conversation
        ]
        yield* lists(conversations)
        const listed = (yield* client.request("session/list", {})).result.sessions as Array<any>
        assert.deepStrictEqual(Arr.map(listed, (s) => [s.sessionId, s.additionalDirectories]), [
          [rooted, [b]],
          [bare, undefined]
        ])
        return { rooted, bare }
      }).pipe(Effect.scoped)

      // A later lacp, with neither session open.
      const later = yield* lacp(fake, dir)
      const listed = (yield* later.request("session/list", {})).result.sessions as Array<any>
      assert.deepStrictEqual(Arr.map(listed, (s) => [s.sessionId, s.additionalDirectories]), [
        [ids.rooted, [b]],
        [ids.bare, undefined]
      ])
      const v1 = yield* lacp(fake, dir, initializeV1)
      const plain = (yield* v1.request("session/list", {})).result.sessions as Array<any>
      assert.deepStrictEqual(Arr.map(plain, (s) => "additionalDirectories" in s), [false, false])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("the client's MCP servers get the roots after the session's directory", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const created = yield* client.request("session/new", {
        cwd,
        additionalDirectories: [b, cwd],
        mcpServers: [{ type: "stdio", name: "fixture", command: process.execPath, args: [fixture], env: [] }]
      })
      const sent1 = yield* prompt(fake, client, created.result.sessionId, "hello")
      yield* fake.emit({
        type: "external_tool_call_request",
        request_id: "1",
        runtime: Fake.runtime(sent1.conversation),
        tool_call_id: "call-1",
        tool_name: "mcp__fixture__roots",
        input: {}
      })
      const response =
        (yield* fake.waitFor((c: any) => c.type === "external_tool_call_response" && c.request_id === "1")) as any
      const roots = yield* Schema.decodeUnknownEffect(RootUris)(response.result.content[0].text)
      assert.deepStrictEqual(
        yield* Effect.forEach(roots, (root) => path.fromFileUrl(new URL(root.uri))),
        [cwd, b]
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a prompt Letta refuses tells nothing: the next one carries the reminder", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const sessionId = yield* open(client, cwd, [b])
      yield* fake.on("input", () => ({ success: true, accepted: false, error: "busy" }))
      const refused = yield* client.request("session/prompt", { sessionId, prompt: text("one") })
      assert.isDefined(refused.error)
      assert.isUndefined((yield* record(dir, sessionId))?.["toldDirectories"])
      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "started" }))
      assert.deepStrictEqual(listedIn((yield* prompt(fake, client, sessionId, "two")).reminder), [b])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a slash command carries no reminder; after a compaction the roots are told again", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const sessionId = yield* open(client, cwd, [b])
      // The session's first prompt is a command: it runs in Letta as a command, and the roots wait.
      const from = (yield* client.updates).length
      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      yield* client.update(idle, from)
      assert.deepStrictEqual(yield* prompts(fake), [])
      assert.deepStrictEqual(listedIn((yield* prompt(fake, client, sessionId, "one")).reminder), [b])
      assert.isUndefined((yield* prompt(fake, client, sessionId, "two")).reminder)

      // A finished compaction may have summarized the reminder away.
      const again = (yield* client.updates).length
      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      yield* client.update(idle, again)
      assert.deepStrictEqual(listedIn((yield* prompt(fake, client, sessionId, "three")).reminder), [b])
      assert.isUndefined((yield* prompt(fake, client, sessionId, "four")).reminder)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("a stored prompt that carries lacp's reminder replays as what the user sent", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* lacp(fake, yield* home)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const sessionId = yield* open(client, cwd, [b])
      const first = yield* prompt(fake, client, sessionId, "hello")
      // Letta stores the content it was sent, with its own reminder parts before lacp's.
      yield* fake.store(first.conversation, [{
        message_type: "user_message",
        id: "u1",
        otid: "prompt-1",
        content: [
          { type: "text", text: "<system-reminder>\nLetta's own context\n</system-reminder>" },
          { type: "text", text: first.reminder },
          { type: "text", text: "hello" }
        ]
      }])
      const from = (yield* client.updates).length
      yield* client.request("session/resume", {
        sessionId,
        cwd,
        additionalDirectories: [b],
        replayFrom: { type: "start" }
      })
      const chunks = Arr.filter((yield* client.updates).slice(from), (u) => u.sessionUpdate === "user_message_chunk")
      assert.deepStrictEqual(Arr.map(chunks, (u) => u.content.text), ["hello"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("v1 is unchanged: the field is ignored, and a v1 session has no roots", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dir = yield* home
      const client = yield* lacp(fake, dir, initializeV1)
      const cwd = yield* directory("lacp-roots-a-")
      const b = yield* directory("lacp-roots-b-")
      const created = yield* client.request("session/new", {
        cwd,
        mcpServers: [],
        additionalDirectories: [b, "not/absolute"]
      })
      const sessionId = created.result.sessionId as string
      const reply = yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(
        Effect.forkChild
      )
      yield* fake.waitFor(isInput)
      const [sentNow] = yield* prompts(fake)
      assert.strictEqual(sentNow?.content, "hello")
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      yield* Fiber.join(reply)
      assert.deepStrictEqual(yield* record(dir, sessionId), {
        version: 1,
        sessionId,
        conversationId: yield* fake.conversation
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("Workspace", () => {
  it.effect("reads the client's paths by their text: absolute, normalized, each once, in order", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      assert.deepStrictEqual(
        Workspace.fromWire(path, ["/b/", "/a/x/../y", "/b", "//c//d", "/"]),
        Result.succeed([
          "/b",
          "/a/y",
          "/c/d",
          "/"
        ])
      )
      for (const none of [undefined, null, []]) {
        assert.deepStrictEqual(Workspace.fromWire(path, none), Result.succeed([]))
      }
      assert.isTrue(Result.isFailure(Workspace.fromWire(path, ["/a", "b"])))
      assert.isTrue(Result.isFailure(Workspace.fromWire(path, ["C:\\work"])))
    }).pipe(Effect.provide(NodePath.layerPosix)))

  it.effect("reads Windows paths with the host's rules", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      assert.deepStrictEqual(
        Workspace.fromWire(path, ["C:\\work\\b\\", "C:\\work\\a\\..\\b"]),
        Result.succeed(["C:\\work\\b"])
      )
      assert.isTrue(Result.isFailure(Workspace.fromWire(path, ["work\\b"])))
    }).pipe(Effect.provide(NodePath.layerWin32)))

  it("lists at most LISTED_MAX roots in a reminder and counts the rest", () => {
    const roots = Arr.makeBy(Workspace.LISTED_MAX + 5, (i) => ({ path: `/root-${i}`, exists: true }))
    const lines = listedIn(Workspace.reminder("/work", { roots, unlisted: 2 }))
    assert.strictEqual(lines.length, Workspace.LISTED_MAX + 1)
    assert.strictEqual(Arr.last(lines).pipe(Option.getOrThrow), "Not listed: 7 more")
  })

  it("says nothing when the list is the one the conversation was told", () => {
    const list = { roots: [{ path: "/b", exists: true }], unlisted: 0 }
    assert.isTrue(Option.isNone(Workspace.notice("/work", list, Option.some(["/b"]))))
    assert.isTrue(Option.isSome(Workspace.notice("/work", list, Option.none())))
    assert.isTrue(Option.isSome(Workspace.notice("/work", list, Option.some(["/b", "/c"]))))
    // No roots, and none told: nothing, whether or not anything was ever said.
    const none = { roots: [], unlisted: 0 }
    assert.isTrue(Option.isNone(Workspace.notice("/work", none, Option.none())))
    assert.isTrue(Option.isNone(Workspace.notice("/work", none, Option.some([]))))
    assert.isTrue(Option.isSome(Workspace.notice("/work", none, Option.some(["/b"]))))
  })
})
