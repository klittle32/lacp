/**
 * The baseline any recovery design has to beat: what happens today when a
 * real lacp process is killed, and a new one is started on the same home.
 *
 * Opt-in, as the repository's end-to-end suite is: set `LACP_E2E_LETTA` to a
 * `letta` executable. Each case uses a throwaway home and project, Letta
 * Code's local backend, and the scripted model (`test/fixtures/scripted-model.mjs`).
 * lacp runs as its own process (`src/main.ts`) and is spoken to over stdio.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, layer as withLayer } from "@effect/vitest"
import {
  Array as Arr,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Queue,
  Schedule,
  Schema,
  Stream,
  String as Str
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const letta = Option.getOrUndefined(Effect.runSync(Config.option(Config.String("LACP_E2E_LETTA"))))

const Text = Schema.Struct({ text: Schema.String })
const Update = Schema.Struct({
  sessionUpdate: Schema.String,
  state: Schema.optionalKey(Schema.String),
  stopReason: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  messageId: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.Unknown)
})
type Update = typeof Update.Type
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown)
})
type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(Message))
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
const decodeUpdate = Schema.decodeUnknownOption(Schema.Struct({ update: Update }))
const decodeText = Schema.decodeUnknownOption(Text)
const decodeReceipt = Schema.decodeUnknownOption(Schema.Struct({ messageId: Schema.String }))
const decodeSession = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }))
const decodeAgent = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

const tempDirectory = (prefix: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }))

const until = <R>(check: Effect.Effect<boolean, never, R>, what: string) =>
  check.pipe(
    Effect.repeat({ until: (held) => held, schedule: Schedule.spaced("20 millis") }),
    Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.die(`timed out waiting for ${what}`) })
  )

/** A throwaway host: a home, a project, the scripted model, and an agent made with `letta` itself. */
const makeHost = Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const home = yield* tempDirectory("lacp-spike-home-")
  const cwd = yield* tempDirectory("lacp-spike-project-")
  const root = path.join(import.meta.dirname, "..", "..", "..")

  const model = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [path.join(root, "test", "fixtures", "scripted-model.mjs")], {
      env: { SCRIPTED_MODEL_SLOW_MS: "4000" },
      extendEnv: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      killSignal: "SIGKILL"
    })
  )
  const port = yield* model.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.map(Option.getOrThrow)
  )

  const env = {
    PATH: yield* Config.String("PATH"),
    HOME: home,
    DISABLE_AUTOUPDATER: "1",
    LETTA_CODE_TELEM: "0",
    DO_NOT_TRACK: "1",
    LETTA_BASE_URL: "http://127.0.0.1:9",
    LMSTUDIO_BASE_URL: `http://127.0.0.1:${Str.trim(port)}/v1`
  }
  const created = yield* spawner.string(
    ChildProcess.make(
      letta ?? "letta",
      ["--backend", "local", "agents", "create", "--name", "lacp-spike", "--model", "lmstudio/mock-model"],
      { cwd, env, extendEnv: false }
    )
  )
  const agent = yield* decodeAgent(created)
  return { root, cwd, env: { ...env, LETTA_AGENT_ID: agent.id } }
})
type Host = Effect.Success<typeof makeHost>

/** One lacp process on `host`, spoken to as an ACP v2 client that never answers a permission request. */
const startLacp = Effect.fnUntraced(function*(host: Host) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [path.join(host.root, "src", "main.ts")], {
      cwd: host.cwd,
      env: {
        ...host.env,
        LACP_AUTH: "local",
        LACP_LETTA_PATH: letta ?? "letta",
        LACP_MODEL: "lmstudio/mock-model",
        LACP_PERMISSION_MODE: "standard",
        LACP_ECHO_PROMPTS: "true",
        LACP_LOG_LEVEL: "error"
      },
      extendEnv: false,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      killSignal: "SIGKILL"
    })
  )
  const outgoing = yield* Queue.unbounded<string>()
  yield* Stream.fromQueue(outgoing).pipe(Stream.encodeText, Stream.run(handle.stdin), Effect.ignore, Effect.forkScoped)
  const received: Array<Message> = []
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => Str.trim(line) !== ""),
    Stream.mapEffect((line) => decodeMessage(line)),
    Stream.runForEach((message) => Effect.sync(() => received.push(message))),
    Effect.ignore,
    Effect.forkScoped
  )

  let nextId = 0
  const request = Effect.fnUntraced(function*(method: string, params: unknown) {
    const id = ++nextId
    yield* Queue.offer(outgoing, `${yield* encodeJson({ jsonrpc: "2.0", id, method, params })}\n`)
    yield* until(Effect.sync(() => Arr.some(received, (m) => m.id === id && m.method === undefined)), method)
    return Option.getOrThrow(Arr.findFirst(received, (m) => m.id === id && m.method === undefined))
  })
  /** The `session/update`s received so far, from index `from` of the messages. */
  const updates = (from = 0): ReadonlyArray<Update> =>
    pipe(
      Arr.drop(received, from),
      Arr.filter((m) => m.method === "session/update"),
      Arr.flatMap((m) => Option.toArray(decodeUpdate(m.params))),
      Arr.map((params) => params.update)
    )
  const texts = (kind: string, from = 0) =>
    pipe(
      updates(from),
      Arr.filter((u) => u.sessionUpdate === kind),
      Arr.flatMap((u) => Option.toArray(decodeText(u.content))),
      Arr.map((content) => content.text)
    )
  yield* request("initialize", {
    protocolVersion: 2,
    info: { name: "t3-code", version: "0.0.0" },
    capabilities: { elicitation: { form: {}, url: {} } },
    clientCapabilities: {},
    clientInfo: { name: "t3-code", version: "0.0.0" }
  })
  return {
    request,
    updates,
    texts,
    /** How many messages have arrived: a mark to read what comes after it. */
    mark: Effect.sync(() => received.length),
    permissionRequests: Effect.sync(() =>
      Arr.filter(received, (m) => m.method === "session/request_permission").length
    ),
    kill: handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore)
  }
})

const prompt = (sessionId: string, text: string, idempotencyKey: string) => ({
  sessionId,
  prompt: [{ type: "text", text }],
  idempotencyKey
})

const receiptOf = (message: Message) => Option.map(decodeReceipt(message.result), (receipt) => receipt.messageId)

withLayer(NodeServices.layer, { excludeTestServices: true })(
  "the baseline: a real lacp killed and started again",
  (it) => {
    it.effect.skipIf(letta === undefined)(
      "killed while the model is answering: Letta Code runs the prompt again by itself, and a keyed retry sends nothing",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost
          const first = yield* startLacp(host)
          const session = yield* decodeSession((yield* first.request("session/new", { cwd: host.cwd })).result)
          // Two prompts with the same text, each answered: Letta Code stores them under two `otid`s.
          for (const key of ["key-a", "key-b"]) {
            const mark = yield* first.mark
            yield* first.request("session/prompt", prompt(session.sessionId, "the same text", key))
            yield* until(
              Effect.sync(() =>
                Arr.some(first.updates(mark), (u) => u.state === "idle" && u.stopReason === "end_turn")
              ),
              "the end of a turn"
            )
          }
          const sent = yield* first.request("session/prompt", prompt(session.sessionId, "SLOW_ANSWER", "key-1"))
          const messageId = Option.getOrThrow(receiptOf(sent))
          yield* Effect.sleep("1 second")
          assert.deepStrictEqual(first.texts("agent_message_chunk"), ["ok", "ok"])
          yield* first.kill

          // A new lacp, as the editor would start one. The client only reopens the session.
          const second = yield* startLacp(host)
          yield* second.request("session/resume", {
            sessionId: session.sessionId,
            cwd: host.cwd,
            replayFrom: { type: "start" }
          })
          yield* until(
            Effect.sync(() => Arr.contains(second.texts("agent_message_chunk"), "Slow answer.")),
            "the answer of the turn Letta Code ran again"
          )
          yield* until(
            Effect.sync(() => Arr.some(second.updates(), (u) => u.state === "idle" && u.stopReason === "end_turn")),
            "the end of that turn"
          )
          // Letta Code stored the prompt again for its second run, under the same `otid`, and echoed it.
          // The client is shown it once (#40), and each of the two prompts with the same text.
          assert.deepStrictEqual(second.texts("user_message_chunk"), ["the same text", "the same text", "SLOW_ANSWER"])
          assert.deepStrictEqual(
            pipe(
              second.updates(),
              Arr.filter((u) => u.sessionUpdate === "user_message_chunk"),
              Arr.map((u) => u.messageId),
              Arr.dedupe
            ).length,
            3
          )
          assert.deepStrictEqual(second.texts("agent_message_chunk"), ["ok", "ok", "Slow answer."])

          // The client retries the prompt under its key: answered from lacp's record, and nothing runs.
          const mark = yield* second.mark
          const retried = yield* second.request("session/prompt", prompt(session.sessionId, "SLOW_ANSWER", "key-1"))
          assert.deepStrictEqual(receiptOf(retried), Option.some(messageId))
          yield* Effect.sleep("6 seconds")
          assert.deepStrictEqual(second.texts("agent_message_chunk", mark), [])
        }),
      180_000
    )

    it.effect.skipIf(letta === undefined)(
      "killed while an approval is pending: the turn is over, nothing says so, and a keyed retry sends nothing",
      () =>
        Effect.gen(function*() {
          const host = yield* makeHost
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const text = "CALL_TOOL {\"name\":\"Bash\",\"args\":{\"command\":\"echo hi >> approved.txt\"}}"
          const first = yield* startLacp(host)
          const session = yield* decodeSession((yield* first.request("session/new", { cwd: host.cwd })).result)
          const sent = yield* first.request("session/prompt", prompt(session.sessionId, text, "key-1"))
          yield* until(Effect.map(first.permissionRequests, (n) => n === 1), "the permission request")
          yield* first.kill

          const second = yield* startLacp(host)
          yield* second.request("session/resume", {
            sessionId: session.sessionId,
            cwd: host.cwd,
            replayFrom: { type: "start" }
          })
          yield* Effect.sleep("10 seconds")
          // Letta Code does not run this one again, and the approval is not asked again.
          assert.strictEqual(yield* second.permissionRequests, 0)
          assert.isFalse(yield* fs.exists(path.join(host.cwd, "approved.txt")))
          // Letta Code stored no result for the tool call, so the replay ends it as `cancelled` (issue #39:
          // it used to be `completed`). The session is idle.
          const tools = Arr.filter(second.updates(), (u) => u.sessionUpdate === "tool_call_update")
          assert.deepStrictEqual(Arr.map(tools, (u) => u.status), ["pending", "cancelled"])
          assert.deepStrictEqual(
            pipe(second.updates(), Arr.filter((u) => u.sessionUpdate === "state_update"), Arr.map((u) => u.state)),
            ["idle"]
          )

          const mark = yield* second.mark
          const retried = yield* second.request("session/prompt", prompt(session.sessionId, text, "key-1"))
          assert.deepStrictEqual(receiptOf(retried), receiptOf(sent))
          yield* Effect.sleep("6 seconds")
          assert.strictEqual(yield* second.permissionRequests, 0)
          assert.deepStrictEqual(second.updates(mark), [])
        }),
      180_000
    )
  }
)
