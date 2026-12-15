/**
 * The journal candidate at each point a process can stop. A "stop" here is
 * the end of one journal and remote instance and the start of another on the
 * same directory: the journal is files only, so a later process has exactly
 * what the files hold, however the earlier one ended.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, layer as withLayer } from "@effect/vitest"
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Schema } from "effect"
import { Journal } from "../src/Journal.ts"
import { Remote } from "../src/Remote.ts"

const SESSION = "session-1"
const MESSAGE = "m-1"

const directory = Effect.flatMap(
  FileSystem.FileSystem,
  (fs) => fs.makeTempDirectoryScoped({ prefix: "lacp-spike-journal-" })
)

/** One process's life on `dir`: its journal and remote are built for `body` and gone after it. */
const process_ = <A, E>(dir: string, body: Effect.Effect<A, E, Journal | Remote>) =>
  Effect.scoped(
    Effect.flatMap(
      Layer.build(Layer.merge(Journal.layer(dir), Remote.layer(dir))),
      (context) => Effect.provide(body, context)
    )
  )

/** Sends a prompt the way lacp would with the journal: intent, the send, the acknowledgement. `stop` ends it early. */
const send = (stop: "before send" | "after send" | "after accept") =>
  Effect.gen(function*() {
    const journal = yield* Journal
    const remote = yield* Remote
    yield* journal.intend(SESSION, MESSAGE)
    if (stop === "before send") return
    yield* remote.submit(MESSAGE)
    if (stop === "after send") return
    yield* journal.accept(SESSION, MESSAGE)
  })

const reconcile = Effect.flatMap(Journal, (journal) => journal.reconcile(SESSION))
const attempts = Effect.flatMap(Remote, (remote) => remote.attempts(MESSAGE))
const stillOpen = Effect.flatMap(Journal, (journal) => Effect.map(journal.open(SESSION), Option.isSome))

withLayer(NodeServices.layer)("the journal candidate", (it) => {
  it.effect("serializes acceptance and worker updates", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(
        dir,
        Effect.gen(function*() {
          const journal = yield* Journal
          yield* journal.intend(SESSION, MESSAGE)
          yield* Effect.all([journal.accept(SESSION, MESSAGE), journal.owe(SESSION, MESSAGE, ["worker"])], {
            concurrency: 2
          })
          assert.deepStrictEqual(
            yield* journal.open(SESSION),
            Option.some({ messageId: MESSAGE, accepted: true, workers: ["worker"] })
          )
        })
      )
      const fs = yield* FileSystem.FileSystem
      assert.deepStrictEqual(yield* fs.readDirectory(dir), [`session-${SESSION}.json`])
    }))

  it.effect("claims a stopped turn once with workers added during lookup", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(
        dir,
        Effect.gen(function*() {
          const journal = yield* Journal
          const remote = yield* Remote
          yield* journal.intend(SESSION, MESSAGE)
          const entered = yield* Deferred.make<void>()
          const resume = yield* Deferred.make<void>()
          const delayed = journal.reconcile(SESSION).pipe(Effect.provideService(
            Remote,
            Remote.of({
              ...remote,
              lookup: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as({ _tag: "Interrupted" } as const)
                )
            })
          ))
          const first = yield* delayed.pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* journal.owe(SESSION, MESSAGE, ["worker"])
          yield* Deferred.succeed(resume, undefined)
          assert.deepStrictEqual(yield* Fiber.join(first), {
            _tag: "Interrupted",
            messageId: MESSAGE,
            lostReports: ["worker"]
          })
          assert.deepStrictEqual(yield* delayed, { _tag: "Nothing" })
        })
      )
    }))

  it.effect("leaves damaged records untouched", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(dir, `session-${SESSION}.json`)
      yield* fs.writeFileString(file, "{")
      const attempt = yield* Effect.exit(
        process_(dir, Effect.flatMap(Journal, (journal) => journal.intend(SESSION, MESSAGE)))
      )
      assert.strictEqual(attempt._tag, "Failure")
      assert.strictEqual(yield* fs.readFileString(file), "{")
      const damaged = new TextEncoder().encode(`{"sessionId":"${SESSION}","extra":"x"}`)
      damaged[damaged.length - 3] = 0xff
      yield* fs.writeFile(file, damaged)
      const corrupt = yield* Effect.exit(
        process_(dir, Effect.flatMap(Journal, (journal) => journal.intend(SESSION, MESSAGE)))
      )
      assert.strictEqual(corrupt._tag, "Failure")
      assert.deepStrictEqual(yield* fs.readFile(file), damaged)
    }))

  it.effect("stopped before the send: the prompt was never taken, and nothing is sent for it", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(dir, send("before send"))
      const [outcome, sent, open] = yield* process_(dir, Effect.all([reconcile, attempts, stillOpen]))
      assert.deepStrictEqual(outcome, { _tag: "NeverSent", messageId: MESSAGE })
      assert.strictEqual(sent, 0)
      assert.isFalse(open)
    }))

  it.effect("stopped after the remote took the prompt, before that was recorded: adopted, not sent again", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(dir, send("after send"))
      const [outcome, sent, open] = yield* process_(dir, Effect.all([reconcile, attempts, stillOpen]))
      assert.deepStrictEqual(outcome, { _tag: "Running", messageId: MESSAGE })
      assert.strictEqual(sent, 1)
      // Still owed: the turn is running, and its end is yet to reach the client.
      assert.isTrue(open)
    }))

  it.effect("the remote finished the turn while no process was there", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(dir, send("after accept"))
      yield* process_(dir, Effect.flatMap(Remote, (remote) => remote.finish(MESSAGE, "the answer")))
      const [outcome, open] = yield* process_(dir, Effect.all([reconcile, stillOpen]))
      assert.deepStrictEqual(outcome, { _tag: "Finished", messageId: MESSAGE, lostReports: [] })
      assert.isFalse(open)
    }))

  it.effect("the remote cut the turn short: the outcome is reported as unknown, with the reports that are lost", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(
        dir,
        Effect.gen(function*() {
          yield* send("after accept")
          yield* (yield* Journal).owe(SESSION, MESSAGE, ["worker-1", "worker-2"])
        })
      )
      yield* process_(dir, Effect.flatMap(Remote, (remote) => remote.interrupt(MESSAGE)))
      const first = yield* process_(dir, reconcile)
      assert.deepStrictEqual(first, {
        _tag: "Interrupted",
        messageId: MESSAGE,
        lostReports: ["worker-1", "worker-2"]
      })
      // Told once: the next process owes nothing.
      assert.deepStrictEqual(yield* process_(dir, reconcile), { _tag: "Nothing" })
    }))

  it.effect("a settled turn leaves nothing, and a late change for it does not bring it back", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      yield* process_(
        dir,
        Effect.gen(function*() {
          const journal = yield* Journal
          yield* send("after accept")
          yield* journal.settle(SESSION, MESSAGE)
          yield* journal.owe(SESSION, MESSAGE, ["late"])
        })
      )
      assert.deepStrictEqual(yield* process_(dir, reconcile), { _tag: "Nothing" })
    }))

  it.effect("fields of the session record that the journal does not know are kept", () =>
    Effect.gen(function*() {
      const dir = yield* directory
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(dir, `session-${SESSION}.json`)
      const Json = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
      yield* fs.writeFileString(
        file,
        yield* Schema.encodeEffect(Json)({ version: 1, sessionId: SESSION, conversationId: "conv-1", promptIds: ["p"] })
      )
      yield* process_(dir, send("after accept"))
      yield* process_(dir, Effect.flatMap(Journal, (journal) => journal.settle(SESSION, MESSAGE)))
      assert.deepStrictEqual(yield* Schema.decodeEffect(Json)(yield* fs.readFileString(file)), {
        version: 1,
        sessionId: SESSION,
        conversationId: "conv-1",
        promptIds: ["p"]
      })
    }))
})
