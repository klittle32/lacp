/**
 * The record lacp keeps of each session in `~/.letta/lacp/sessions`: what it
 * reads back, what an older lacp left there, and what it does with a file or
 * a directory it cannot use.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  pipe,
  Record as Rec,
  References,
  Schema,
  type Scope
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { SessionIds } from "../src/agent/SessionIds.ts"
import { Host } from "../src/Host.ts"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import { initializeHybrid, sent, startWith } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const Json = Schema.fromJsonString(Schema.Unknown)
const encodeJson = Schema.encodeEffect(Json)
const decodeJson = Schema.decodeUnknownEffect(Json)

/** The store of one lacp process on `home`. Each call is a new process: nothing is shared but the files. */
const store = (home: string) =>
  Layer.build(SessionIds.layer.pipe(
    Layer.provide(Host.layerTest({ home })),
    Layer.provide(NodeServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto)
  )).pipe(Effect.map((context) => Context.get(context, SessionIds)))

const sessionsDirectory = (home: string) =>
  Effect.map(Path.Path, (path) => path.join(home, ".letta", "lacp", "sessions"))

/** Puts files in a home's session directory, as some lacp process left them. */
const leave = Effect.fnUntraced(function*(home: string, files: Record<string, unknown>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* sessionsDirectory(home)
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* Effect.forEach(Rec.toEntries(files), ([name, content]) =>
    Effect.flatMap(
      typeof content === "string" ? Effect.succeed(content) : encodeJson(content),
      (text) => fs.writeFileString(path.join(directory, name), text)
    ))
})

const stored = Effect.fnUntraced(function*(home: string, name: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* decodeJson(yield* fs.readFileString(path.join(yield* sessionsDirectory(home), name)))
})

const files = Effect.fnUntraced(function*(home: string) {
  const fs = yield* FileSystem.FileSystem
  return Arr.sort(
    yield* fs.readDirectory(yield* sessionsDirectory(home)),
    (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  )
})

/** Runs `body` with the warnings it logs collected in `warnings` instead of printed. */
const warned = <A, E, R>(body: (warnings: ReadonlyArray<string>) => Effect.Effect<A, E, R>) => {
  const warnings: Array<string> = []
  const collect = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel !== "Warn") return
    warnings.push(pipe(Arr.isArray(message) ? message : [message], Arr.map((part) => String(part)), Arr.join(" ")))
  })
  return body(warnings).pipe(
    Effect.provide(Logger.layer([collect])),
    Effect.provideService(References.MinimumLogLevel, "Debug")
  )
}

const home = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix: "lacp-home-" }))

const live = <A, E>(
  name: string,
  body: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>
) => it.live(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

/** The two files lacp 0.2.4 wrote for a session and its conversation. */
const pairFiles = (sessionId: string, conversationId: string) => ({
  [`session-${sessionId}.json`]: { sessionId, conversationId },
  [`conversation-${conversationId}.json`]: { sessionId, conversationId }
})

describe("session records", () => {
  live(
    "recovers the resumed alias and roots if a crash left its index unwritten or stale",
    Effect.forEach(
      [{}, { "conversation-conv-a.json": { sessionId: "lacp-gone", conversationId: "conv-a" } }],
      (index) =>
        Effect.gen(function*() {
          const dir = yield* home
          const record = { sessionId: "lacp-a", conversationId: "conv-a", additionalDirectories: ["/extra"] }
          yield* leave(dir, { "session-lacp-a.json": record, ...index })
          const ids = yield* store(dir)
          assert.deepStrictEqual(yield* ids.conversationOf("lacp-a"), Option.some("conv-a"))
          assert.deepStrictEqual(yield* ids.sessionOf("conv-a"), Option.some("lacp-a"))
          assert.deepStrictEqual(yield* ids.listing("conv-a"), Option.some(record))
          yield* ids.remove("lacp-a")
          assert.deepStrictEqual(yield* ids.sessionOf("conv-a"), Option.none())
        })
    )
  )

  live(
    "a cold alias read cannot displace the newer index on disk",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, { ...pairFiles("lacp-old", "conv"), ...pairFiles("lacp-new", "conv") })
      const ids = yield* store(dir)
      yield* ids.read("lacp-old")
      assert.deepStrictEqual(yield* ids.sessionOf("conv"), Option.some("lacp-new"))
    })
  )

  live(
    "reading an older alias cannot replace the conversation's current index",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, pairFiles("lacp-old", "conv"))
      const ids = yield* store(dir)
      yield* ids.record("lacp-new", "conv")
      assert.deepStrictEqual(yield* ids.conversationOf("lacp-old"), Option.some("conv"))
      assert.deepStrictEqual(yield* ids.sessionOf("conv"), Option.some("lacp-new"))
      assert.strictEqual(Option.getOrThrow(yield* ids.listing("conv")).sessionId, "lacp-new")
    })
  )

  live(
    "a delayed disk read cannot restore an obsolete conversation or reverse index",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, pairFiles("lacp-race", "old"))
      const fs = yield* FileSystem.FileSystem
      const read = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let first = true
      const delayed = Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fs,
          readFileString: (file, encoding) =>
            fs.readFileString(file, encoding).pipe(
              Effect.tap(() => {
                if (!first) return Effect.void
                first = false
                return Deferred.succeed(read, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              })
            )
        })
      )
      const context = yield* Layer.build(SessionIds.layer.pipe(
        Layer.provide(Host.layerTest({ home: dir })),
        Layer.provide(delayed),
        Layer.provide(NodeServices.layer),
        Layer.provide(SecureRandom.layerWebCrypto)
      ))
      const ids = Context.get(context, SessionIds)
      const stale = yield* ids.read("lacp-race").pipe(Effect.forkChild)
      yield* Deferred.await(read)
      yield* ids.record("lacp-race", "new")
      yield* Deferred.succeed(resume, undefined)
      assert.strictEqual(Option.getOrThrow(yield* Fiber.join(stale)).conversationId, "new")
      assert.deepStrictEqual(yield* ids.sessionOf("old"), Option.none())
      assert.deepStrictEqual(yield* ids.sessionOf("new"), Option.some("lacp-race"))
    })
  )

  live(
    "round-trips a record through the files",
    Effect.gen(function*() {
      const dir = yield* home
      const first = yield* store(dir)
      const sessionId = yield* first.make
      assert.isTrue(Option.isNone(yield* first.read(sessionId)))

      // A session can have a record before it has a conversation.
      assert.strictEqual((yield* first.upsert(sessionId)).sessionId, sessionId)
      assert.deepStrictEqual(yield* stored(dir, `session-${sessionId}.json`), { version: 1, sessionId })
      assert.isTrue(Option.isNone(yield* first.conversationOf(sessionId)))
      assert.deepStrictEqual(yield* files(dir), [`session-${sessionId}.json`])

      yield* first.upsert(sessionId, { conversationId: "conv-1" })
      assert.deepStrictEqual(yield* stored(dir, `session-${sessionId}.json`), {
        version: 1,
        sessionId,
        conversationId: "conv-1"
      })
      // Whole files only: no temporary file is left next to them.
      assert.deepStrictEqual(yield* files(dir), ["conversation-conv-1.json", `session-${sessionId}.json`])

      const later = yield* store(dir)
      assert.deepStrictEqual(
        Option.map(yield* later.read(sessionId), (record) => record.conversationId),
        Option.some("conv-1")
      )
      assert.deepStrictEqual(yield* later.conversationOf(sessionId), Option.some("conv-1"))
      assert.deepStrictEqual(yield* later.sessionOf("conv-1"), Option.some(sessionId))
    })
  )

  live(
    "keeps a record for a session opened on a conversation id",
    Effect.gen(function*() {
      const dir = yield* home
      yield* (yield* store(dir)).upsert("conv-7", { conversationId: "conv-7" })
      // The record is under the conversation's id, so it needs no index entry.
      assert.deepStrictEqual(yield* files(dir), ["session-conv-7.json"])

      const later = yield* store(dir)
      assert.isTrue(Option.isSome(yield* later.read("conv-7")))
      assert.isFalse(later.isProvisional("conv-7"))
      // `session/list` reports such a conversation under its own id either way.
      assert.isTrue(Option.isNone(yield* later.sessionOf("conv-7")))
    })
  )

  live(
    "resolves the pair files of an older lacp in both directions",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, pairFiles("lacp-old", "conv-old"))
      const ids = yield* store(dir)
      assert.deepStrictEqual(yield* ids.conversationOf("lacp-old"), Option.some("conv-old"))
      assert.deepStrictEqual(yield* ids.sessionOf("conv-old"), Option.some("lacp-old"))
      assert.deepStrictEqual(
        yield* ids.read("lacp-old"),
        Option.some({ sessionId: "lacp-old", conversationId: "conv-old" })
      )

      // Changing the record turns the pair into a versioned record, which an older lacp still reads as its pair.
      yield* ids.upsert("lacp-old")
      assert.deepStrictEqual(yield* stored(dir, "session-lacp-old.json"), {
        version: 1,
        sessionId: "lacp-old",
        conversationId: "conv-old"
      })
      assert.deepStrictEqual(yield* stored(dir, "conversation-conv-old.json"), {
        sessionId: "lacp-old",
        conversationId: "conv-old"
      })
    })
  )

  it.live("lists and resumes a session an older lacp recorded", () =>
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, pairFiles("lacp-old", "conv-old"))
      const fake = yield* Fake.make
      const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: dir, cwd: "/work" }
      })
      yield* client.request("initialize", initializeHybrid)
      yield* fake.on("conversation_list", () => ({
        success: true,
        conversations: [{ id: "conv-old", agent_id: Fake.AGENT_ID, summary: "Say hello", last_message_at: null }]
      }))
      const listed = yield* client.request("session/list", {})
      assert.deepStrictEqual(Arr.map(listed.result.sessions, (s: any) => s.sessionId), ["lacp-old"])

      const resumed = yield* client.request("session/resume", { sessionId: "lacp-old", cwd: "/work" })
      assert.isDefined(resumed.result)
      const [runtimeStart] = yield* sent(fake, "runtime_start")
      assert.strictEqual(runtimeStart.conversation_id, "conv-old")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  live(
    "keeps the fields of a newer lacp it does not know",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, {
        "session-lacp-a.json": { version: 1, sessionId: "lacp-a", parent: "lacp-z", roots: ["/work"] }
      })
      yield* (yield* store(dir)).upsert("lacp-a", { conversationId: "conv-a" })
      assert.deepStrictEqual(yield* stored(dir, "session-lacp-a.json"), {
        version: 1,
        sessionId: "lacp-a",
        parent: "lacp-z",
        roots: ["/work"],
        conversationId: "conv-a"
      })
    })
  )

  live(
    "removes a record and its index entry",
    Effect.gen(function*() {
      const dir = yield* home
      const ids = yield* store(dir)
      yield* ids.record("lacp-a", "conv-a")
      yield* ids.record("lacp-b", "conv-b")
      yield* ids.remove("lacp-a")
      // Removing what is not there is not an error.
      yield* ids.remove("lacp-a")
      yield* ids.remove("lacp-never")

      assert.deepStrictEqual(yield* files(dir), ["conversation-conv-b.json", "session-lacp-b.json"])
      yield* Effect.forEach([ids, yield* store(dir)], (each) =>
        Effect.gen(function*() {
          assert.isTrue(Option.isNone(yield* each.read("lacp-a")))
          assert.isTrue(Option.isNone(yield* each.conversationOf("lacp-a")))
          assert.isTrue(Option.isNone(yield* each.sessionOf("conv-a")))
          assert.deepStrictEqual(yield* each.sessionOf("conv-b"), Option.some("lacp-b"))
        }))

      // A removed session can be recorded again.
      yield* ids.record("lacp-a", "conv-a2")
      assert.deepStrictEqual(yield* (yield* store(dir)).sessionOf("conv-a2"), Option.some("lacp-a"))
    })
  )

  live(
    "removes the record an older lacp left",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, pairFiles("lacp-old", "conv-old"))
      yield* (yield* store(dir)).remove("lacp-old")
      assert.deepStrictEqual(yield* files(dir), [])
    })
  )

  live(
    "drops the index entry of a conversation the session left",
    Effect.gen(function*() {
      const dir = yield* home
      const ids = yield* store(dir)
      yield* ids.record("lacp-a", "conv-1")
      yield* ids.record("lacp-a", "conv-2")
      assert.deepStrictEqual(yield* files(dir), ["conversation-conv-2.json", "session-lacp-a.json"])
      assert.isTrue(Option.isNone(yield* ids.sessionOf("conv-1")))
      assert.deepStrictEqual(yield* ids.sessionOf("conv-2"), Option.some("lacp-a"))
    })
  )

  live(
    "ignores an index entry whose session no longer names the conversation",
    Effect.gen(function*() {
      const dir = yield* home
      yield* leave(dir, { "conversation-conv-x.json": { sessionId: "lacp-gone", conversationId: "conv-x" } })
      assert.isTrue(Option.isNone(yield* (yield* store(dir)).sessionOf("conv-x")))
    })
  )

  live(
    "ignores a corrupt record with a warning, and replaces it at the next write",
    warned((warnings) =>
      Effect.gen(function*() {
        const dir = yield* home
        yield* leave(dir, {
          "session-lacp-torn.json": "{\"sessionId\":\"lacp-to",
          "session-lacp-shape.json": { sessionId: 7 },
          "session-lacp-other.json": { sessionId: "lacp-else", conversationId: "conv-else" },
          "conversation-conv-torn.json": "not json"
        })
        const ids = yield* store(dir)
        assert.isTrue(Option.isNone(yield* ids.read("lacp-torn")))
        assert.isTrue(Option.isNone(yield* ids.conversationOf("lacp-shape")))
        assert.isTrue(Option.isNone(yield* ids.read("lacp-other")))
        assert.isTrue(Option.isNone(yield* ids.sessionOf("conv-torn")))
        assert.strictEqual(warnings.length, 4)
        assert.match(warnings[0] ?? "", /Ignoring the session record .*session-lacp-torn\.json/)

        // One warning per file, not one per `session/list`.
        yield* ids.read("lacp-torn")
        yield* ids.sessionOf("conv-torn")
        assert.strictEqual(warnings.length, 4)

        yield* ids.record("lacp-torn", "conv-torn")
        assert.deepStrictEqual(yield* (yield* store(dir)).sessionOf("conv-torn"), Option.some("lacp-torn"))
      })
    )
  )

  live(
    "ignores the record of a newer lacp with a warning, and leaves its file alone",
    warned((warnings) =>
      Effect.gen(function*() {
        const dir = yield* home
        const newer = { version: 2, sessionId: "lacp-new", conversationId: "conv-new", shape: { changed: true } }
        yield* leave(dir, {
          "session-lacp-new.json": newer,
          "conversation-conv-new.json": { sessionId: "lacp-new", conversationId: "conv-new" }
        })
        const ids = yield* store(dir)
        assert.isTrue(Option.isNone(yield* ids.read("lacp-new")))
        assert.isTrue(Option.isNone(yield* ids.conversationOf("lacp-new")))
        // The conversation then lists under its own id, where it can still be opened.
        assert.isTrue(Option.isNone(yield* ids.sessionOf("conv-new")))
        assert.strictEqual(warnings.length, 1)
        assert.match(warnings[0] ?? "", /a newer lacp wrote it \(version 2/)

        // The session still works in this process, and the newer record is not overwritten.
        yield* ids.record("lacp-new", "conv-other")
        assert.deepStrictEqual(yield* ids.conversationOf("lacp-new"), Option.some("conv-other"))
        assert.strictEqual(warnings.length, 2)
        assert.deepStrictEqual(yield* stored(dir, "session-lacp-new.json"), newer)
        assert.deepStrictEqual(yield* files(dir), ["conversation-conv-new.json", "session-lacp-new.json"])
      })
    )
  )

  live(
    "only warns when the directory cannot be written",
    warned((warnings) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* home
        // A file where the directory would be: nothing can be created or read under it.
        yield* fs.makeDirectory(path.join(dir, ".letta"))
        yield* fs.writeFileString(path.join(dir, ".letta", "lacp"), "in the way")

        const ids = yield* store(dir)
        assert.isTrue(Option.isNone(yield* ids.read("lacp-a")))
        assert.strictEqual((yield* ids.upsert("lacp-a", { conversationId: "conv-a" })).conversationId, "conv-a")
        assert.isTrue(Arr.some(warnings, (warning) => /Could not save the record of session lacp-a/.test(warning)))
        // The record holds for this process.
        assert.deepStrictEqual(yield* ids.conversationOf("lacp-a"), Option.some("conv-a"))
        assert.deepStrictEqual(yield* ids.sessionOf("conv-a"), Option.some("lacp-a"))
        yield* ids.remove("lacp-a")
        assert.isTrue(Option.isNone(yield* ids.read("lacp-a")))
        // A later process finds nothing, and is not failed by the directory either.
        assert.isTrue(Option.isNone(yield* (yield* store(dir)).conversationOf("lacp-a")))
      })
    )
  )

  live(
    "keeps ids that are not safe file names in memory only",
    Effect.gen(function*() {
      const dir = yield* home
      const ids = yield* store(dir)
      yield* ids.record("../lacp-x", "conv-x")
      assert.deepStrictEqual(yield* ids.conversationOf("../lacp-x"), Option.some("conv-x"))
      assert.isTrue(Option.isNone(yield* (yield* store(dir)).conversationOf("../lacp-x")))
      yield* ids.remove("../lacp-x")
      assert.isTrue(Option.isNone(yield* ids.conversationOf("../lacp-x")))
    })
  )
})
