/**
 * Smoke test against a real T3 Code. Installs a T3 Code release (the nightly by
 * default) into a cache, runs it headless with this checkout of lacp as a
 * "Local ACP command" provider, and drives T3's web UI in Chrome:
 *
 * 1. A prompt that starts a background subagent: its report must appear and
 *    the turn must end on its own.
 * 2. The same prompt, stopped while the subagent runs: the turn must end at once.
 * 3. A second prompt in the stopped thread, whose session T3 closed: T3 must
 *    resume it with a replay, take lacp's replayed history and `replay_complete`
 *    without an "Unsupported ACP update" row or a doubled prompt, and answer.
 * 4. A model request that fails once: Letta's retry must show as a readable row,
 *    not as T3's "Unsupported ACP update".
 * 5. A prompt that makes the model ask the user a question, twice: T3 must show
 *    lacp's `elicitation/create` as a form (not decline it), and the option
 *    chosen in the first and the own answer typed in the second must each
 *    reach the model and continue the turn.
 * 6. Long prompts on a small context window, so that Letta compacts the
 *    conversation: T3 must show the compaction in the turn it happened in, with
 *    no "Unsupported ACP update" row and no run of its own for it, and lacp must
 *    have sent every `compaction_update` between a turn's `running` and its `idle`.
 * 7. The compacted thread, stopped and prompted again, so that T3 resumes a
 *    conversation whose history begins at a compaction: lacp must replay the
 *    stored compaction as a completed `compaction_update` before
 *    `replay_complete`, and T3 must resume, answer, start no run of its own,
 *    show no "Unsupported ACP update" row and show each prompt once.
 * 8. Only the threads the smoke test prompted may have Letta conversations: the
 *    sessions T3 opens to check its providers must leave nothing in Letta.
 * 9. lacp advertises `session.delete`, so T3 deletes the sessions of its provider
 *    checks on its own: each delete must succeed, none may be of a prompted
 *    thread (those resumed in steps 3 and 7, after the first delete), and lacp
 *    must have forgotten no conversation.
 * 10. T3's own fork action on a finished thread, and a prompt in the fork (run
 *     after step 5, before the context window shrinks): T3 must send one
 *     `session/fork` without a cut point, prompt the returned session with no
 *     `session/resume`, and show the source's turn and the fork's answer with
 *     no "Unsupported ACP update" row. The fork must have a record of its own
 *     with its conversation and its parent, and the source no further prompt.
 * 11. The project tracks a second folder outside its own (`t3 project add
 *     --track`), and lacp advertises `session.additionalDirectories`: T3 must
 *     send that folder as `additionalDirectories` on the `session/new` of a
 *     thread (and on none of its provider checks' sessions), and the model
 *     must have been told it in lacp's reminder, which the scripted model
 *     quotes back into the thread.
 * 12. A prompt with an image attached through the composer's file input, in a
 *     thread that is then stopped and prompted again: T3 must send the image as
 *     an ACP `image` block, and when it resumes the thread lacp must replay that
 *     prompt with its image, as a `user_message_chunk` under the prompt's id
 *     (#37). T3 must take the replayed image without an "Unsupported ACP update"
 *     row, show each prompt once, and answer.
 *
 * Letta Code runs on its local backend against the scripted model in
 * test/fixtures/scripted-model.mjs, so no Letta account or model provider is
 * needed. Screenshots, lacp's log, T3's output and the T3 home land in the
 * output directory printed at the end.
 *
 *   npm run smoke:t3
 *
 * Environment (all optional):
 * - T3_SMOKE_VERSION: version or npm tag of `t3` (default `nightly`)
 * - T3_SMOKE_BROWSER: a Chrome or Chromium executable (default: the installed Google Chrome)
 * - T3_SMOKE_CACHE: where T3 Code releases are kept (default ~/.cache/lacp/t3-smoke)
 * - T3_SMOKE_OUT: the output directory (default: a new temporary directory)
 * - T3_SMOKE_PORT: T3's port (default 3799)
 * - LACP_LETTA_PATH, LACP_LETTA_RUNTIME: passed on to lacp
 *
 * macOS and Linux.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import {
  Array as Arr,
  Clock,
  Config,
  Console,
  Deferred,
  type Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Record as Rec,
  Schedule,
  Schema,
  Stream,
  String as Str
} from "effect"
import { Base64 } from "effect/encoding"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { chromium, type Page } from "playwright-core"

class SmokeFailed extends Schema.TaggedError<SmokeFailed, { readonly brand: unique symbol }>()("SmokeFailed", {
  step: Schema.String,
  message: Schema.String
}) {}

const fail = (step: string) => (cause: unknown) => new SmokeFailed({ step, message: String(cause) })

/** The provider's display name in T3. */
const PROVIDER = "lacp smoke"
const SPAWN_WORKER = "SPAWN_WORKER and list the directory"
const FAIL_ONCE = "FAIL_ONCE and say hello"
const THINK_ALOUD = "THINK_ALOUD and carry on"
const ASK_USER = "ASK_USER which library"
const FORK_PROMPT = "THINK_ALOUD in the fork"
const IMAGE_PROMPT = "THINK_ALOUD about the picture"
const AFTER_IMAGE_PROMPT = "THINK_ALOUD once more"
/** A 1x1 PNG, base64-encoded: the image the image check attaches. */
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
/** About 4,000 tokens: three of them fill the 40,000-token window the compaction check gives the agent. */
const LONG_PROMPT = `Remember this. ${Arr.join(Arr.makeBy(2000, (i) => `item-${i}`), " ")}`
const COMPACTION_WINDOW = 40_000
/** How long the scripted subagent works: long enough to stop it, like a real worker. */
const WORKER_MS = 8000

const repo = fileURLToPath(new URL("..", import.meta.url))
const node = process.execPath

const SmokeConfig = Config.all({
  version: Config.String("T3_SMOKE_VERSION").pipe(Config.withDefault("nightly")),
  browser: Config.option(Config.String("T3_SMOKE_BROWSER")),
  cache: Config.String("T3_SMOKE_CACHE").pipe(Config.withDefault(`${homedir()}/.cache/lacp/t3-smoke`)),
  out: Config.option(Config.String("T3_SMOKE_OUT")),
  port: Config.Port("T3_SMOKE_PORT").pipe(Config.withDefault(3799)),
  lettaPath: Config.option(Config.String("LACP_LETTA_PATH")),
  lettaRuntime: Config.option(Config.String("LACP_LETTA_RUNTIME"))
})
type SmokeConfig = Config.Success<typeof SmokeConfig>

// --- processes ----------------------------------------------------------------

/** Runs a command to completion and returns its output; a non-zero exit fails the step. */
const run = Effect.fnUntraced(
  function*(step: string, command: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, { env, extendEnv: true, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    )
    const [output, code] = yield* Effect.all([handle.all.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode], {
      concurrency: 2
    })
    if (code !== 0) {
      return yield* new SmokeFailed({ step, message: `${command} exited with ${code}:\n${Str.slice(output, -2000)}` })
    }
    return output
  },
  (effect, step) =>
    effect.pipe(Effect.scoped, Effect.catchTag("PlatformError", (error) => Effect.fail(fail(step)(error))))
)

/**
 * Starts a process for the rest of the scope, copies its output to
 * `<out>/<name>.log`, and returns the first capture of `ready` in its output.
 */
const startService = Effect.fnUntraced(function*(options: {
  readonly name: string
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: Record<string, string>
  readonly cwd: string
  readonly ready: RegExp
  readonly out: string
}) {
  const step = `start ${options.name}`
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const log = yield* fs.open(path.join(options.out, `${options.name}.log`), { flag: "a" })
  const handle = yield* spawner.spawn(
    ChildProcess.make(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      extendEnv: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      killSignal: "SIGTERM",
      forceKillAfter: "5 seconds"
    })
  )
  const ready = yield* Deferred.make<string>()
  const encoder = new TextEncoder()
  yield* handle.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      log.writeAll(encoder.encode(`${line}\n`)).pipe(
        Effect.andThen(Option.match(Option.fromNullishOr(options.ready.exec(line)?.[1]), {
          onNone: () => Effect.void,
          onSome: (value) => Deferred.succeed(ready, value)
        }))
      )
    ),
    Effect.ignore,
    Effect.forkScoped
  )
  const exited = handle.exitCode.pipe(
    Effect.flatMap((code) =>
      new SmokeFailed({ step, message: `${options.name} exited with ${code}; see ${options.name}.log` })
    )
  )
  return yield* Deferred.await(ready).pipe(
    Effect.raceFirst(exited),
    Effect.timeoutOrElse({
      duration: "2 minutes",
      orElse: () => new SmokeFailed({ step, message: `${options.name} did not start; see ${options.name}.log` })
    })
  )
}, Effect.catchTag("PlatformError", (error) => Effect.fail(fail("start a process")(error))))

// --- T3 Code ------------------------------------------------------------------

/** Installs the T3 Code release once per version, and returns it. */
const installT3 = Effect.fnUntraced(function*(config: SmokeConfig) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const version = /^\d+\.\d+\.\d+/.test(config.version)
    ? config.version
    : Str.trim(yield* run("resolve the T3 Code version", "npm", ["view", `t3@${config.version}`, "version"]))
  const home = path.join(config.cache, "home")
  const binary = path.join(home, "runtime", "versions", version, "t3")
  if (!(yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => false)))) {
    yield* Console.log(`Installing T3 Code ${version} into ${config.cache}…`)
    const prefix = path.join(config.cache, "npm", version)
    yield* run("install T3 Code", "npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", `t3@${version}`])
    yield* run("download T3 Code", node, [path.join(prefix, "node_modules", "t3", "bin", "t3.mjs"), "--version"], {
      T3CODE_HOME: home
    })
  }
  return { version, binary }
})

const CreatedAgent = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** What the fork check reads of a session's record (`src/agent/SessionIds.ts`). */
const ForkRecord = Schema.fromJsonString(Schema.Struct({
  conversationId: Schema.optional(Schema.String),
  parentSessionId: Schema.optional(Schema.String)
}))

/** T3's settings: this checkout of lacp as a Local ACP command, on Letta's local backend and the scripted model. */
const t3Settings = (options: {
  readonly config: SmokeConfig
  readonly modelUrl: string
  readonly lettaHome: string
  readonly logFile: string
  readonly agentId: string
}) => {
  const passOn = (name: string, value: Option.Option<string>) =>
    Option.match(value, {
      onNone: () => ({}),
      onSome: (value) => ({ [name]: value })
    })
  const environment = {
    LACP_AUTH: "local",
    LETTA_AGENT_ID: options.agentId,
    LACP_MODEL: "lmstudio/mock-model",
    LACP_PERMISSION_MODE: "unrestricted",
    LACP_LOG_FILE: options.logFile,
    LACP_LOG_LEVEL: "trace",
    LACP_CAPTURE_WIRE: "true",
    LMSTUDIO_BASE_URL: options.modelUrl,
    LETTA_BASE_URL: "http://127.0.0.1:9",
    HOME: options.lettaHome,
    DISABLE_AUTOUPDATER: "1",
    LETTA_CODE_TELEM: "0",
    DO_NOT_TRACK: "1",
    ...passOn("LACP_LETTA_PATH", options.config.lettaPath),
    ...passOn("LACP_LETTA_RUNTIME", options.config.lettaRuntime)
  }
  return {
    providerInstances: {
      lacpsmoke: {
        driver: "acpRegistry",
        displayName: PROVIDER,
        enabled: true,
        environment: pipe(
          environment,
          Rec.toEntries,
          Arr.map(([name, value]) => ({ name, value, sensitive: false }))
        ),
        config: {
          source: "local",
          commandPath: node,
          commandArgs: [`${repo}src/main.ts`],
          authMethodId: "",
          customModels: []
        }
      }
    }
  }
}

// --- the browser ----------------------------------------------------------------

/** One step in the browser. */
const ui = <A>(step: string, action: () => Promise<A>) => Effect.tryPromise({ try: action, catch: fail(step) })

const launchBrowser = (executable: Option.Option<string>) =>
  Effect.acquireRelease(
    ui(
      "launch Chrome (set T3_SMOKE_BROWSER to a Chrome or Chromium executable)",
      () =>
        chromium.launch(Option.match(executable, {
          onNone: () => ({ channel: "chrome" }),
          onSome: (executablePath) => ({ executablePath })
        }))
    ),
    (browser) => Effect.promise(() => browser.close())
  )

const screenshot = (page: Page, file: string) => ui(`save ${file}`, () => page.screenshot({ path: file }))

const threadText = (page: Page) =>
  ui("read the thread", () => page.locator("main").innerText()).pipe(Effect.map(withoutTitle))

/**
 * The thread's text without its header ("lacp-smoke / <title>"). Until T3
 * has named a thread its title is the first prompt, which would count as a
 * second copy of that prompt.
 */
const withoutTitle = (text: string): string => {
  const lines = Str.split(text, "\n")
  const separator = Arr.findFirstIndex(lines, (line) => Str.trim(line) === "/")
  const isHeader = Option.exists(
    separator,
    (at) => at <= 2 && Arr.some(Arr.take(lines, at), (line) => Str.trim(line) === "lacp-smoke")
  )
  if (!isHeader) return text
  const title = pipe(
    Arr.drop(lines, Option.getOrThrow(separator) + 1),
    Arr.findFirstIndex((line) => Str.trim(line) !== ""),
    Option.map((offset) => Option.getOrThrow(separator) + 1 + offset)
  )
  return Option.match(title, {
    onNone: () => text,
    onSome: (at) => Arr.join(Arr.drop(lines, at + 1), "\n")
  })
}

/** Waits until the thread's text satisfies `done`. */
const waitForThread = (page: Page, step: string, done: (text: string) => boolean, timeout: Duration.Input) =>
  threadText(page).pipe(
    Effect.repeat({ schedule: Schedule.spaced("500 millis"), until: done }),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        threadText(page).pipe(
          Effect.flatMap((text) =>
            new SmokeFailed({
              step,
              message: `timed out; the thread shows: ${pipe(text, Str.replace(/\s+/g, " "), Str.slice(-500))}`
            })
          )
        )
    })
  )

/** Pairs the browser with the server. */
const pair = (page: Page, pairingUrl: string) => {
  const step = "pair with T3 Code"
  return ui(step, () => page.goto(pairingUrl)).pipe(
    Effect.andThen(
      ui(step, () => page.waitForURL((url) => !Str.startsWith(url.pathname, "/pair"), { timeout: 60_000 }))
    )
  )
}

/** One step of T3's first-run setup: skip importing projects, or continue. */
const setupStep = (page: Page) => {
  const step = "finish T3's first-run setup"
  return Effect.gen(function*() {
    const skipImport = page.getByRole("button", { name: "Do not import projects" })
    const visible = yield* ui(step, () => skipImport.isVisible())
    const next = visible ? skipImport : page.getByRole("button", { name: "Continue", exact: true }).first()
    yield* ui(step, () => next.click())
  })
}

/** Steps through T3's first-run setup until it is done. */
const finishSetup = (page: Page) =>
  Effect.suspend(() =>
    Str.includes(page.url(), "/welcome")
      ? setupStep(page).pipe(Effect.andThen(Effect.sleep("1500 millis")), Effect.as(true))
      : Effect.succeed(false)
  ).pipe(Effect.repeat({ while: (pending) => pending, times: 10 }))

/** Opens T3; a navigation of T3's own (after its setup, say) can interrupt the first try. */
const openT3 = (page: Page, base: string) =>
  ui("open T3 Code", () => page.goto(base)).pipe(Effect.retry({ times: 3, schedule: Schedule.spaced("1 second") }))

/** Types a prompt into the composer and sends it. A long one is inserted at once, as a paste would be. */
const sendPrompt = (page: Page, step: string, prompt: string) =>
  ui(step, () => page.locator("[data-testid=\"composer-editor\"]").first().click()).pipe(
    Effect.andThen(
      ui(step, () => prompt.length > 500 ? page.keyboard.insertText(prompt) : page.keyboard.type(prompt))
    ),
    Effect.andThen(ui(step, () => page.keyboard.press("Enter")))
  )

/** Opens a new thread on the lacp provider with the scripted model and sends `prompt`, with a file attached if one is given. */
const startThread = (page: Page, base: string, prompt: string, attachment: Option.Option<string> = Option.none()) => {
  const step = "start a thread on lacp with the scripted model"
  return openT3(page, base).pipe(Effect.andThen(Effect.gen(function*() {
    const newThread = page.locator("[aria-label=\"New thread\"]")
    if ((yield* ui(step, () => newThread.count())) > 0) yield* ui(step, () => newThread.first().click())
    yield* ui(step, () => page.locator("[data-chat-provider-model-picker]").first().click())
    yield* ui(step, () => page.locator(`[aria-label^="${PROVIDER}"]`).first().click())
    yield* ui(step, () => page.getByPlaceholder("Search models...").fill("mock-model"))
    // lacp starts Letta Code before T3 lists its models.
    yield* ui(
      step,
      () =>
        page.locator("[role=option]").filter({ hasText: "mock-model" }).filter({ hasText: PROVIDER }).first().click({
          timeout: 120_000
        })
    )
    // This nightly leaves the model picker open over the composer.
    yield* ui(step, () => page.keyboard.press("Escape"))
    if (Option.isSome(attachment)) {
      // The composer's own file input, hidden behind its "Attach files" button.
      const attach = "attach an image in the composer"
      yield* ui(
        attach,
        () => page.locator("[data-chat-composer-form] input[type=\"file\"]").first().setInputFiles(attachment.value)
      )
      // T3 reads the file and shows it in the composer before it can be sent.
      yield* ui(attach, () => page.locator("[data-chat-composer-form] img").first().waitFor({ timeout: 15_000 }))
    }
    yield* sendPrompt(page, step, prompt)
  })))
}

const seconds = (since: number) => Clock.currentTimeMillis.pipe(Effect.map((now) => (now - since) / 1000))

/** The subagent's report appears, and the turn ends on its own. */
const reportCheck = Effect.fnUntraced(function*(page: Page, base: string, out: string) {
  const path = yield* Path.Path
  yield* startThread(page, base, SPAWN_WORKER)
  const sent = yield* Clock.currentTimeMillis
  const text = yield* waitForThread(
    page,
    "the report appears and the turn ends on its own",
    (text) => /Worked for/.test(text),
    "3 minutes"
  )
  const took = yield* seconds(sent)
  yield* screenshot(page, path.join(out, "1-report.png"))
  if (!Str.includes(text, "Here is the listing")) {
    return yield* new SmokeFailed({ step: "the report appears", message: "the turn ended without the report" })
  }
  return `the report was shown and the turn ended on its own, ${took.toFixed(1)} s after the prompt`
})

/** Stopping a turn that waits for its subagent ends it at once. */
const stopCheck = Effect.fnUntraced(function*(page: Page, base: string, out: string) {
  const path = yield* Path.Path
  yield* startThread(page, base, SPAWN_WORKER)
  // The subagent's tool call shows once it has started; the turn then waits for its report.
  yield* waitForThread(page, "the subagent starts", (text) => /List directory|Tool/.test(text), "3 minutes")
  yield* Effect.sleep("2 seconds")
  const stopped = yield* Clock.currentTimeMillis
  yield* ui("press Stop", () => page.locator("button[aria-label=\"Stop generation\"]").first().click())
  yield* waitForThread(page, "Stop ends the turn", (text) => Str.includes(text, "Run interrupted"), "5 seconds")
  const took = yield* seconds(stopped)
  yield* screenshot(page, path.join(out, "2-stop.png"))
  return `Stop ended the waiting turn after ${took.toFixed(1)} s`
})

const occurrences = (text: string, part: string) => Str.split(text, part).length - 1

/**
 * A prompt in the thread that was just stopped. T3 closed its session, so it
 * resumes it with a replay: lacp sends the history, each message emptied
 * first, and `replay_complete`, none of which T3 Code's ACP version knows.
 */
const resumeCheck = Effect.fnUntraced(function*(page: Page, out: string, logFile: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const step = "a resumed thread answers"
  yield* ui(step, () => page.locator("[data-testid=\"composer-editor\"]").first().click())
  yield* ui(step, () => page.keyboard.type(THINK_ALOUD))
  yield* ui(step, () => page.keyboard.press("Enter"))
  yield* waitForThread(
    page,
    step,
    (text) => /Worked for/.test(text) && Str.includes(text, "Thought about it."),
    "3 minutes"
  )
  yield* ui("open the work log", () => page.getByText(/^Worked for/).last().click())
  yield* Effect.sleep("1 second")
  const text = yield* threadText(page)
  yield* screenshot(page, path.join(out, "3-resume.png"))
  const log = yield* fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log")))
  // The messages as lacp's trace log quotes them.
  const resumes = occurrences(log, String.raw`\"method\":\"session/resume\"`)
  const markers = occurrences(log, String.raw`\"sessionUpdate\":\"replay_complete\"`)
  if (resumes === 0 || markers !== resumes) {
    return yield* new SmokeFailed({
      step: "T3 resumes the thread with a replay",
      message: `${resumes} session/resume requests and ${markers} replay_complete updates in lacp.log`
    })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  const shown = { first: occurrences(text, SPAWN_WORKER), second: occurrences(text, THINK_ALOUD) }
  if (shown.first !== 1 || shown.second !== 1) {
    return yield* new SmokeFailed({
      step,
      message: `the thread shows the first prompt ${shown.first} times and the second ${shown.second} times`
    })
  }
  return `T3 resumed the stopped thread with a replay (${markers} replay_complete), showed each prompt once and `
    + "no unsupported row, and answered"
})

/** A retried model request shows as a row with its own text in the turn's work log. */
const retryCheck = Effect.fnUntraced(function*(page: Page, base: string, out: string) {
  const path = yield* Path.Path
  yield* startThread(page, base, FAIL_ONCE)
  yield* waitForThread(
    page,
    "the retried request answers",
    (text) => /Worked for/.test(text) && Str.includes(text, "Recovered after a retry"),
    "3 minutes"
  )
  yield* ui("open the work log", () => page.getByText(/^Worked for/).first().click())
  const text = yield* waitForThread(
    page,
    "the retry shows in the work log",
    (text) => /Retrying/.test(text),
    "5 seconds"
  )
  yield* screenshot(page, path.join(out, "4-retry.png"))
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step: "the retry shows", message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  return `the retry showed as "${
    pipe(
      /Retrying[^\n]*/.exec(text)?.[0],
      Option.fromNullishOr,
      Option.map(Str.trim),
      Option.getOrUndefined
    )
  }"`
})

/** T3's answers to `elicitation/create`, as lacp's trace log quotes them: the action and the content, if any. */
const formAnswers = (log: string) =>
  Arr.flatMap(Str.split(log, "\n"), (line) => {
    const action = captured(line, /\\"result\\":\{\\"action\\":\\"([a-z_]+)\\"/)
    if (action === undefined) return []
    const content = captured(line, /\\"content\\":(\{[^}]*\})/)
    return [{ action, content: content === undefined ? "" : Str.replaceAll(content, "\\", "") }]
  })

/**
 * The model asks the user a question. T3 must show lacp's `elicitation/create`
 * as a form (the header, the question, each option with its description, and a
 * place for an own answer), not decline it. Choosing an option, and then, for a
 * second question, typing an own answer, must each continue the turn with that
 * answer in the model's next request (the scripted model repeats it).
 */
const questionCheck = Effect.fnUntraced(function*(page: Page, base: string, out: string, logFile: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const readLog = fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log")))
  const logged = (yield* readLog).length
  const sinceStart = Effect.map(readLog, (log) => Str.slice(log, logged))
  const OWN_ANSWER = "Something else entirely"
  const OWN_ANSWER_HINT = "Type your own answer"

  /**
   * Waits for T3 to show the form; if it does not, says how T3 answered the request instead.
   *
   * `asked` is how many questions the thread has had. A nightly that folds an
   * earlier turn away (0.1.17-nightly.20261214.6235) shows fewer "Asked" rows
   * than that, so any count from one up to it passes. The earlier form is gone
   * by then (its place for an own answer is waited away after each answer), and
   * the log check below counts the requests themselves.
   */
  const formShows = (step: string, asked: number) =>
    waitForThread(
      page,
      step,
      (text) =>
        occurrences(text, "Asked; waiting for the answer.") >= 1 &&
        occurrences(text, "Asked; waiting for the answer.") <= asked &&
        Str.includes(text, "Which library should we use?") &&
        Str.includes(text, "Typed effects") && Str.includes(text, "No dependency") &&
        Str.includes(text, OWN_ANSWER_HINT),
      "3 minutes"
    ).pipe(
      Effect.catchTag("SmokeFailed", (error) =>
        Effect.flatMap(sinceStart, (log) =>
          new SmokeFailed({
            step,
            message: `${error.message}; T3 answered the form requests with: ${
              Arr.join(Arr.map(formAnswers(log), (answer) => `${answer.action} ${answer.content}`), " | ")
            }`
          })))
    )
  const answerReaches = (step: string, answer: string) =>
    waitForThread(
      page,
      step,
      (text) =>
        Str.includes(text, "ANSWER answered:") && Str.includes(text, answer) && !Str.includes(text, OWN_ANSWER_HINT),
      "3 minutes"
    )

  yield* startThread(page, base, ASK_USER)
  const form = yield* formShows("T3 shows the question as a form", 1)
  yield* screenshot(page, path.join(out, "5-question-form.png"))
  if (!Str.includes(form, "Library")) {
    return yield* new SmokeFailed({ step: "T3 shows the question as a form", message: "the header is not shown" })
  }
  const choose = "choose an option of the form"
  yield* ui(choose, () => page.locator("button[aria-pressed]").filter({ hasText: "Plain promises" }).first().click())
  yield* Effect.sleep("500 millis")
  const submit = page.getByRole("button", { name: "Submit", exact: true })
  if (yield* ui(choose, () => submit.isVisible())) yield* ui(choose, () => submit.click())
  yield* answerReaches("the chosen option reaches the model", "\"Plain promises\"")

  // The same question again, answered in the user's own words.
  yield* sendPrompt(page, "ask again", ASK_USER)
  yield* formShows("T3 shows the second form", 2)
  const own = "type an own answer"
  yield* ui(own, () => page.locator("[data-testid=\"composer-editor\"]").first().click())
  yield* ui(own, () => page.keyboard.type(OWN_ANSWER))
  yield* screenshot(page, path.join(out, "5-question-own-answer.png"))
  yield* ui(own, () => page.keyboard.press("Enter"))
  yield* Effect.sleep("500 millis")
  if (yield* ui(own, () => submit.isVisible())) yield* ui(own, () => submit.click())
  const text = yield* answerReaches("the own answer reaches the model", `"${OWN_ANSWER}"`)
  yield* Effect.sleep("2 seconds")
  yield* screenshot(page, path.join(out, "5-question-answered.png"))

  const log = yield* sinceStart
  const step = "a question is a form"
  const requests = Arr.filter(
    Str.split(log, "\n"),
    (line) => Str.includes(line, String.raw`\"method\":\"elicitation/create\"`)
  )
  const answers = formAnswers(log)
  if (requests.length !== 2 || !Arr.every(answers, (answer) => answer.action === "accept") || answers.length !== 2) {
    return yield* new SmokeFailed({
      step,
      message: `lacp sent ${requests.length} elicitation/create; T3 answered: ${
        Arr.join(Arr.map(answers, (answer) => `${answer.action} ${answer.content}`), " | ")
      }`
    })
  }
  if (Str.includes(log, String.raw`\"method\":\"$/cancel_request\"`)) {
    return yield* new SmokeFailed({ step, message: "a form request was cancelled" })
  }
  const session = captured(requests[0] ?? "", /\\"sessionId\\":\\"([^"\\]+)\\"/)
  const states = pipe(
    sentUpdates(log),
    Arr.filter((update) => update.kind === "state_update" && update.session === session),
    Arr.map((update) => update.state ?? "unknown")
  )
  const exchange = ["running", "requires_action", "running", "idle"]
  if (Arr.join(states, " ") !== Arr.join([...exchange, ...exchange], " ")) {
    return yield* new SmokeFailed({ step, message: `the thread's states were ${Arr.join(states, ", ")}` })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  return "T3 showed each of 2 questions as a form (header, question, both options with their descriptions, a place "
    + `for an own answer) and answered ${Arr.join(Arr.map(answers, (answer) => `accept ${answer.content}`), " then ")}`
    + "; the model got each answer and the turn went on; each exchange was running, requires_action, running, idle"
})

/** The first capture of `pattern` in `line`. */
const captured = (line: string, pattern: RegExp) => Option.getOrUndefined(Option.fromNullishOr(pattern.exec(line)?.[1]))

/** The state and compaction updates lacp sent, in order, as its trace log quotes them. */
const sentUpdates = (log: string) =>
  Arr.flatMap(Str.split(log, "\n"), (line) => {
    const kind = captured(line, /\\"sessionUpdate\\":\\"(state_update|compaction_update)\\"/)
    const session = captured(line, /\\"sessionId\\":\\"([^"\\]+)\\"/)
    if (kind === undefined || session === undefined) return []
    return [{
      kind,
      session,
      state: captured(line, /\\"state\\":\\"([a-z_]+)\\"/),
      status: captured(line, /\\"status\\":\\"([a-z_]+)\\"/),
      compactionId: captured(line, /\\"compactionId\\":\\"([^"\\]+)\\"/)
    }]
  })

/**
 * Letta compacts a conversation that outgrew a small context window. T3 shows
 * the compaction in the turn it happened in, starts no run of its own for it,
 * and shows no unsupported row. lacp reported it inside a turn only.
 */
const compactionCheck = Effect.fnUntraced(function*(
  page: Page,
  base: string,
  out: string,
  logFile: string,
  shrinkWindow: Effect.Effect<unknown, SmokeFailed, ChildProcessSpawner.ChildProcessSpawner>
) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const step = "a compaction shows in its turn"
  const updates = fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log")), Effect.map(sentUpdates))
  const compactions = Effect.map(updates, Arr.filter((u) => u.kind === "compaction_update"))
  const before = (yield* compactions).length
  yield* shrinkWindow
  // A turn that only answers has no work log in T3, so the turns are counted by the idles lacp sent.
  const idles = Effect.map(updates, (all) => Arr.filter(all, (u) => u.kind === "state_update" && u.state === "idle"))
  const idleBefore = (yield* idles).length
  /** Waits for the thread's `n`th turn to end, and for T3 to show its answer. */
  const turnEnds = (n: number) =>
    idles.pipe(
      Effect.repeat({ schedule: Schedule.spaced("500 millis"), until: (all) => all.length >= idleBefore + n }),
      Effect.timeoutOrElse({
        duration: "3 minutes",
        orElse: () => new SmokeFailed({ step: `turn ${n} of the long conversation ends`, message: "timed out" })
      }),
      Effect.andThen(Effect.sleep("2 seconds"))
    )
  yield* startThread(page, base, LONG_PROMPT)
  yield* turnEnds(1)
  // Letta compacts once the next request would not fit: with these prompts, on the third.
  let prompts = 1
  while (prompts < 8 && (yield* compactions).length === before) {
    prompts += 1
    yield* sendPrompt(page, step, LONG_PROMPT)
    yield* turnEnds(prompts)
  }
  // A run T3 started on its own for the compaction would show up now.
  yield* Effect.sleep("5 seconds")
  const working = yield* ui(step, () => page.locator("button[aria-label=\"Stop generation\"]").count())
  const text = yield* threadText(page)
  yield* screenshot(page, path.join(out, "6-compaction.png"))
  /** T3 marks a completed compaction in the thread, at the point of the turn where it happened. */
  const markers = occurrences(text, "Context compacted")

  const statuses = Arr.map((yield* compactions).slice(before), (u) => u.status ?? "none")
  if (statuses.length === 0) {
    return yield* new SmokeFailed({ step, message: `Letta did not compact in ${prompts} long prompts` })
  }
  // Every compaction update lacp sent, in any thread: after that session's `running`, before its `idle`.
  const states = new Map<string, string>()
  const open = new Set<string>()
  for (const update of yield* updates) {
    if (update.kind === "state_update") {
      if (update.state === "idle" && open.has(update.session)) {
        return yield* new SmokeFailed({ step, message: "lacp sent an idle with a compaction still in progress" })
      }
      states.set(update.session, update.state ?? "unknown")
      continue
    }
    const state = states.get(update.session) ?? "not in a turn"
    if (state !== "running" && state !== "requires_action") {
      return yield* new SmokeFailed({ step, message: `lacp sent a compaction_update while the session was ${state}` })
    }
    if (update.status === undefined) {
      return yield* new SmokeFailed({ step, message: "lacp sent a compaction_update without a status" })
    }
    if (update.status === "in_progress") open.add(update.session)
    else open.delete(update.session)
  }
  if (!Arr.contains(statuses, "completed") || Arr.contains(statuses, "failed")) {
    return yield* new SmokeFailed({ step, message: `the compaction's statuses were ${Arr.join(statuses, ", ")}` })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  if (markers !== 1) {
    return yield* new SmokeFailed({
      step: "T3 records one compaction",
      message: `the thread shows "Context compacted" ${markers} times`
    })
  }
  // The turns only answered, so none has a work log. A run T3 started for the compaction would be working or have one.
  if (working !== 0 || Str.includes(text, "Worked for") || occurrences(text, "Remember this.") !== prompts) {
    return yield* new SmokeFailed({
      step: "T3 starts no run of its own for a compaction",
      message: `after ${prompts} prompts the thread shows: ${pipe(text, Str.replace(/\s+/g, " "), Str.slice(-300))}`
    })
  }
  return {
    prompts,
    result: "Letta compacted on prompt " + prompts + " of a " + COMPACTION_WINDOW + "-token window; lacp sent "
      + Arr.join(statuses, ", ") + " inside the turn; T3 showed \"Context compacted\" once in that turn, no run of "
      + "its own and no unsupported row"
  }
})

const isCompactionUpdate = (line: string) => Str.includes(line, String.raw`\"sessionUpdate\":\"compaction_update\"`)

/** The lines of lacp's trace log from its last `session/resume` request to that replay's `replay_complete`. */
const lastReplay = (log: string) => {
  const lines = Str.split(log, "\n")
  return pipe(
    Arr.findLastIndex(lines, (line) => Str.includes(line, String.raw`\"method\":\"session/resume\"`)),
    Option.map((from) => lines.slice(from + 1)),
    Option.flatMap((rest) =>
      pipe(
        Arr.findFirstIndex(rest, (line) => Str.includes(line, String.raw`\"sessionUpdate\":\"replay_complete\"`)),
        Option.map((end) => Arr.take(rest, end))
      )
    )
  )
}

/**
 * The thread the compaction check left open is stopped mid-turn and prompted
 * again. T3 closed its session, so it resumes it with a replay, and on the
 * local backend that history begins at the stored summary of the compaction:
 * lacp replays it as a completed `compaction_update`, outside any turn. T3
 * must take it as history: resume, answer, and start no run of its own.
 */
const resumeCompactedCheck = Effect.fnUntraced(function*(page: Page, out: string, logFile: string, prompts: number) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const step = "a compacted thread resumes"
  const readLog = fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log")))
  const logged = (yield* readLog).length
  const markersBefore = occurrences(yield* threadText(page), "Context compacted")
  // A turn that waits for its subagent, stopped: T3 closes the session, as in the stop check.
  yield* sendPrompt(page, step, SPAWN_WORKER)
  yield* waitForThread(page, "the subagent starts", (text) => /List directory|Tool/.test(text), "3 minutes")
  yield* Effect.sleep("2 seconds")
  yield* ui("press Stop", () => page.locator("button[aria-label=\"Stop generation\"]").first().click())
  const stopped = yield* waitForThread(
    page,
    "Stop ends the turn",
    (text) => Str.includes(text, "Run interrupted"),
    "5 seconds"
  )
  const worked = occurrences(stopped, "Worked for")
  yield* sendPrompt(page, step, THINK_ALOUD)
  yield* waitForThread(
    page,
    step,
    (text) => occurrences(text, "Worked for") > worked && Str.includes(text, "Thought about it."),
    "3 minutes"
  )
  // A run T3 started on its own for the replayed compaction would show up now.
  yield* Effect.sleep("5 seconds")
  const working = yield* ui(step, () => page.locator("button[aria-label=\"Stop generation\"]").count())
  const text = yield* threadText(page)
  yield* screenshot(page, path.join(out, "7-resume-compacted.png"))

  const log = Str.slice(yield* readLog, logged)
  const replay = lastReplay(log)
  if (Option.isNone(replay)) {
    return yield* new SmokeFailed({ step, message: "no session/resume with a replay_complete in lacp.log" })
  }
  const replayed = Arr.filter(replay.value, isCompactionUpdate)
  const ids = Arr.dedupe(
    Arr.flatMap(
      replayed,
      (line) => Option.toArray(Option.fromNullishOr(captured(line, /\\"compactionId\\":\\"([^"\\]+)\\"/)))
    )
  )
  // A replayed id is made from the stored row's id, never the random one of a live compaction.
  if (
    replayed.length === 0 ||
    !Arr.every(replayed, (line) => Str.includes(line, String.raw`\"status\":\"completed\"`)) ||
    Arr.some(ids, (id) => /^compaction-[0-9a-f]{8}-[0-9a-f]{4}-/.test(id))
  ) {
    return yield* new SmokeFailed({
      step: "lacp replays the stored compaction",
      message: `${replayed.length} compaction_update in the replay, with the ids ${Arr.join(ids, ", ")}`
    })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  const shown = {
    long: occurrences(text, "Remember this."),
    stopped: occurrences(text, SPAWN_WORKER),
    resumed: occurrences(text, THINK_ALOUD)
  }
  if (shown.long !== prompts || shown.stopped !== 1 || shown.resumed !== 1) {
    return yield* new SmokeFailed({
      step: "T3 shows each prompt once",
      message: `the thread shows the long prompt ${shown.long} times (sent ${prompts}), the stopped one `
        + `${shown.stopped} times and the resumed one ${shown.resumed} times`
    })
  }
  // One work log more than before: the resumed prompt's. A run for the replayed compaction would add another.
  if (working !== 0 || occurrences(text, "Worked for") !== worked + 1) {
    return yield* new SmokeFailed({
      step: "T3 starts no run of its own for a replayed compaction",
      message: `the thread shows: ${pipe(text, Str.replace(/\s+/g, " "), Str.slice(-300))}`
    })
  }
  const live = Arr.filter(Str.split(log, "\n"), isCompactionUpdate).length - replayed.length
  return `T3 resumed the compacted thread; lacp replayed ${replayed.length} stored compaction as completed (`
    + `${Arr.join(ids, ", ")}) before replay_complete, and sent ${live} live compaction updates in this step; T3 `
    + "answered, started no run of its own, showed no unsupported row and each prompt once; \"Context compacted\" "
    + `shows ${occurrences(text, "Context compacted")} times (${markersBefore} before the resume)`
    + (Str.includes(text, "Earlier messages are not shown")
      ? "; the \"Earlier messages are not shown\" row shows"
      : "; no \"Earlier messages are not shown\" row shows")
})

/**
 * T3 Code's own fork action ("Fork from this response", on the last response
 * of a thread) and a prompt in the fork it opens. T3 sends `session/fork` in
 * its alpha.3 shape with the fork's first prompt, takes the returned session
 * as live and prompts it with no `session/resume`. The fork must answer, show
 * the source's turn above its own, and leave the source's session alone.
 */
const forkCheck = Effect.fnUntraced(function*(
  page: Page,
  base: string,
  out: string,
  logFile: string,
  lettaHome: string
) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const step = "T3 forks a thread and the fork answers"
  yield* startThread(page, base, THINK_ALOUD)
  yield* waitForThread(
    page,
    "the thread to fork answers",
    (text) => /Worked for/.test(text) && Str.includes(text, "Thought about it."),
    "3 minutes"
  )
  const source = page.url()
  const action = page.locator("button[aria-label=\"Fork from this response\"]")
  if ((yield* ui(step, () => action.count())) === 0) {
    return yield* new SmokeFailed({
      step: "T3 offers its fork action",
      message: "no \"Fork from this response\" button, although lacp advertises session.fork"
    })
  }
  yield* ui("press Fork from this response", () => action.last().click())
  yield* waitForThread(
    page,
    "T3 opens the fork",
    (text) => Str.includes(text, "Forked from conversation"),
    "30 seconds"
  )
  if (page.url() === source) {
    return yield* new SmokeFailed({ step: "T3 opens the fork", message: "T3 stayed in the thread that was forked" })
  }
  yield* sendPrompt(page, step, FORK_PROMPT)
  yield* waitForThread(
    page,
    step,
    (text) => occurrences(text, "Thought about it.") === 2 && occurrences(text, "Worked for") === 2,
    "3 minutes"
  )
  // A late row (an unsupported update, a second run) would show by now.
  yield* Effect.sleep("2 seconds")
  const text = yield* threadText(page)
  yield* screenshot(page, path.join(out, "10-fork.png"))
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  // Counted by the messages' own buttons, not by their text: until T3 has named a thread, its title is the prompt.
  const count = (label: string) => ui(step, () => page.locator(`button[aria-label="${label}"]`).count())
  const shown = {
    source: Str.includes(text, THINK_ALOUD),
    fork: Str.includes(text, FORK_PROMPT),
    messages: yield* count("Copy message"),
    responses: yield* count("Fork from this response")
  }
  if (!shown.source || !shown.fork || shown.messages !== 4 || shown.responses !== 2) {
    return yield* new SmokeFailed({
      step,
      message: `the fork shows ${shown.messages} messages, ${shown.responses} of them responses` +
        (shown.source ? "" : ", not the source's prompt") + (shown.fork ? "" : ", not its own prompt")
    })
  }

  const lines: ReadonlyArray<string> = Str.split(
    yield* fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log"))),
    "\n"
  )
  const requests = Arr.filter(lines, (line) => Str.includes(line, String.raw`\"method\":\"session/fork\"`))
  if (requests.length !== 1) {
    return yield* new SmokeFailed({ step, message: `${requests.length} session/fork requests in lacp.log` })
  }
  // T3 forks the head only: its request names no cut point.
  if (Arr.some(requests, (line) => /\\"(cursorId|cursor|messageId|position)\\"/.test(line))) {
    return yield* new SmokeFailed({ step, message: "T3's session/fork names a cut point" })
  }
  // lacp's own log message, from src/agent/Agent.ts.
  const forked = Arr.flatMap(lines, (line) => {
    const ids = / message="Forked session (\S+) into (\S+): Letta conversation (\S+) /.exec(line)
    const [from, child, conversation] = [ids?.[1], ids?.[2], ids?.[3]]
    return from === undefined || child === undefined || conversation === undefined
      ? []
      : [{ from, child, conversation }]
  })
  const [fork, ...others] = forked
  if (fork === undefined || others.length > 0) {
    return yield* new SmokeFailed({ step, message: `lacp forked ${forked.length} sessions for one session/fork` })
  }
  const of = (method: string, sessionId: string) =>
    Arr.filter(
      lines,
      (line) =>
        Str.includes(line, String.raw`\"method\":\"${method}\"`) &&
        Str.includes(line, String.raw`\"sessionId\":\"${sessionId}\"`)
    ).length
  const counts = {
    prompts: of("session/prompt", fork.child),
    resumes: of("session/resume", fork.child),
    sourcePrompts: of("session/prompt", fork.from)
  }
  if (counts.prompts !== 1 || counts.resumes !== 0 || counts.sourcePrompts !== 1) {
    return yield* new SmokeFailed({
      step: "T3 prompts the fork with no resume",
      message: `${counts.prompts} session/prompt and ${counts.resumes} session/resume for the fork, and ` +
        `${counts.sourcePrompts} session/prompt for its source`
    })
  }
  const states = pipe(
    sentUpdates(Arr.join(lines, "\n")),
    Arr.filter((update) => update.kind === "state_update" && update.session === fork.child),
    Arr.map((update) => update.state ?? "")
  )
  if (Arr.join(states, ",") !== "running,idle") {
    return yield* new SmokeFailed({ step, message: `the fork's states were ${Arr.join(states, ", ")}` })
  }
  // The fork's record: its own conversation, and its parent.
  const record = yield* fs.readFileString(
    path.join(lettaHome, ".letta", "lacp", "sessions", `session-${fork.child}.json`)
  ).pipe(
    Effect.flatMap(Schema.decodeEffect(ForkRecord)),
    Effect.mapError(fail("read the fork's session record"))
  )
  if (record.conversationId !== fork.conversation || record.parentSessionId !== fork.from) {
    return yield* new SmokeFailed({
      step: "the fork has a record of its own",
      message: `the record names conversation ${record.conversationId} and parent ${record.parentSessionId}`
    })
  }
  return "T3's \"Fork from this response\" opened a fork; with its first prompt T3 sent one session/fork (alpha.3 "
    + "shape, no cut point), then prompted the returned session with no session/resume; the fork answered "
    + "(running, idle), showed the source's turn and its own prompt once each and no unsupported row; its record "
    + "names its own conversation and its parent, and the source got no further prompt"
})

/**
 * A thread of a project that tracks a second folder: T3 sends the folder as an
 * additional directory, and lacp tells the model. The scripted model answers
 * `QUOTE_CONTEXT` with the lines it was told that hold the needle, and only
 * lacp's reminder lists the folder as `- <path>` (T3's own `<workspace_folders>`
 * block writes `- name (folder): <path>`).
 */
const rootsCheck = Effect.fnUntraced(function*(
  page: Page,
  base: string,
  out: string,
  logFile: string,
  second: string
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const step = "T3 sends the project's second folder, and the model is told it"
  yield* startThread(page, base, `QUOTE_CONTEXT - ${second}`)
  // The prompt shows the path once; the answer, the reminder's line, shows it again.
  const text = yield* waitForThread(
    page,
    step,
    (text) => Str.includes(text, "NOT_IN_CONTEXT") || occurrences(text, second) >= 2,
    "3 minutes"
  )
  yield* screenshot(page, path.join(out, "11-second-folder.png"))
  if (Str.includes(text, "NOT_IN_CONTEXT")) {
    return yield* new SmokeFailed({ step, message: "the model was not told the second folder" })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  const lines = Str.split(yield* fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log"))), "\n")
  const opened = Arr.filter(lines, (line) => Str.includes(line, String.raw`\"method\":\"session/new\"`))
  const withRoots = Arr.filter(opened, (line) => Str.includes(line, String.raw`\"additionalDirectories\":[`))
  if (!Arr.some(withRoots, (line) => Str.includes(line, second))) {
    return yield* new SmokeFailed({
      step,
      message: `none of T3's ${opened.length} session/new requests names ${second} in additionalDirectories`
    })
  }
  const toldLine = Arr.findFirst(
    lines,
    (line) => Str.includes(line, "Told the agent the session's additional directories") && Str.includes(line, second)
  )
  if (Option.isNone(toldLine)) {
    return yield* new SmokeFailed({ step, message: "lacp did not log that it told the agent the folder" })
  }
  return `T3 sent the tracked folder as additionalDirectories on ${withRoots.length} of ${opened.length} `
    + "session/new requests (the threads'; its provider checks send none), and the model quoted lacp's reminder line "
    + "for it back into the thread"
})

/**
 * A prompt with an image, attached through the composer's file input, in a
 * thread that is then stopped mid-turn and prompted again. T3 sends the image
 * as an ACP `image` block. T3 closed the session at the stop, so it resumes it
 * with a replay, and lacp replays the stored prompt with its image: its text
 * and the image as `user_message_chunk` updates under the id the prompt had
 * live (#37). T3 must take that as history: no "Unsupported ACP update" row,
 * each prompt once, and an answer.
 */
const imageCheck = Effect.fnUntraced(function*(page: Page, base: string, out: string, logFile: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const step = "a prompt's image is replayed"
  const readLog = fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log")))
  const logged = (yield* readLog).length
  const file = path.join(out, "smoke-image.png")
  const bytes = yield* Effect.fromResult(Base64.decode(TINY_PNG)).pipe(Effect.mapError(fail(step)))
  yield* fs.writeFile(file, bytes).pipe(Effect.mapError(fail(step)))

  yield* startThread(page, base, IMAGE_PROMPT, Option.some(file))
  const first = yield* waitForThread(
    page,
    "the prompt with the image is answered",
    (text) => /Worked for/.test(text) && Str.includes(text, "Thought about it."),
    "3 minutes"
  )
  // A turn that waits for its subagent, stopped: T3 closes the session, as in the stop check.
  yield* sendPrompt(page, step, SPAWN_WORKER)
  yield* waitForThread(page, "the subagent starts", (text) => /List directory|Tool/.test(text), "3 minutes")
  yield* Effect.sleep("2 seconds")
  yield* ui("press Stop", () => page.locator("button[aria-label=\"Stop generation\"]").first().click())
  yield* waitForThread(page, "Stop ends the turn", (text) => Str.includes(text, "Run interrupted"), "5 seconds")
  yield* sendPrompt(page, step, AFTER_IMAGE_PROMPT)
  yield* waitForThread(
    page,
    step,
    (text) => occurrences(text, "Thought about it.") > occurrences(first, "Thought about it."),
    "3 minutes"
  )
  yield* Effect.sleep("2 seconds")
  const text = yield* threadText(page)
  yield* screenshot(page, path.join(out, "12-image.png"))

  const lines = Str.split(Str.slice(yield* readLog, logged), "\n")
  // The messages as lacp's trace log quotes them. Only that an image block is there is read, never its data.
  const imageBlock = String.raw`{\"type\":\"image\"`
  const prompted = Arr.filter(
    lines,
    (line) => Str.includes(line, String.raw`\"method\":\"session/prompt\"`) && Str.includes(line, imageBlock)
  )
  if (prompted.length !== 1) {
    return yield* new SmokeFailed({
      step: "T3 sends the attached image as an image block",
      message: `${prompted.length} session/prompt requests with an image block in lacp.log`
    })
  }
  const replay = lastReplay(Arr.join(lines, "\n"))
  if (Option.isNone(replay)) {
    return yield* new SmokeFailed({ step, message: "no session/resume with a replay_complete in lacp.log" })
  }
  const userChunks = Arr.filter(
    replay.value,
    (line) => Str.includes(line, String.raw`\"sessionUpdate\":\"user_message_chunk\"`)
  )
  const messageId = (chunks: ReadonlyArray<string>) =>
    Option.flatMapNullishOr(Arr.head(chunks), (line) => captured(line, /\\"messageId\\":\\"([^"\\]+)\\"/))
  const imageChunks = Arr.filter(userChunks, (line) => Str.includes(line, `${String.raw`\"content\":`}${imageBlock}`))
  const textChunks = Arr.filter(userChunks, (line) => Str.includes(line, IMAGE_PROMPT))
  const sameMessage = Option.isSome(messageId(imageChunks)) &&
    Option.getOrUndefined(messageId(imageChunks)) === Option.getOrUndefined(messageId(textChunks))
  if (imageChunks.length !== 1 || textChunks.length !== 1 || !sameMessage) {
    return yield* new SmokeFailed({
      step: "lacp replays the prompt with its image",
      message: `${imageChunks.length} image chunks and ${textChunks.length} text chunks of the image's prompt in `
        + `the replay (${userChunks.length} user chunks), ${sameMessage ? "under one id" : "not under one id"}`
    })
  }
  if (Str.includes(text, "Unsupported ACP update")) {
    return yield* new SmokeFailed({ step, message: "T3 shows an \"Unsupported ACP update\" row" })
  }
  const shown = {
    pictured: occurrences(text, IMAGE_PROMPT),
    stopped: occurrences(text, SPAWN_WORKER),
    resumed: occurrences(text, AFTER_IMAGE_PROMPT)
  }
  if (shown.pictured !== 1 || shown.stopped !== 1 || shown.resumed !== 1) {
    return yield* new SmokeFailed({
      step: "T3 shows each prompt once",
      message: `the thread shows the prompt with the image ${shown.pictured} times, the stopped one `
        + `${shown.stopped} times and the resumed one ${shown.resumed} times`
    })
  }
  return "T3 sent the attached image as an image block; after a stop it resumed the thread, and lacp replayed the "
    + "prompt as its text and its image under one message id; T3 showed no unsupported row and each prompt once, "
    + `and answered${Str.includes(text, "[ACP image") ? "; the thread shows T3's \"[ACP image\" text" : ""}`
})

/** Counts, in lacp's log, the sessions T3 opened and the Letta conversations they created, which only a prompt may do. */
const conversationCheck = Effect.fnUntraced(function*(logFile: string, prompted: number) {
  const fs = yield* FileSystem.FileSystem
  const lines = Str.split(yield* fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log"))), "\n")
  // lacp's own log messages, from src/agent/Agent.ts.
  const opened = Arr.filter(lines, (line) => Str.includes(line, "message=\"Opened session ")).length
  const created = Arr.filter(lines, (line) => / message="Session \S+ now has Letta conversation /.test(line)).length
  if (created !== prompted) {
    return yield* new SmokeFailed({
      step: "only prompted sessions have conversations",
      message: `${created} Letta conversations for ${prompted} prompted threads (T3 opened ${opened} sessions)`
    })
  }
  return `T3 opened ${opened} sessions; only the ${prompted} prompted threads created Letta conversations`
})

/**
 * lacp advertises `session.delete`, so T3 deletes sessions on its own: the one
 * each provider check opened, and any hidden session of a text generation it
 * runs through lacp. Every such delete must succeed, none may be of a thread
 * the smoke test prompted (those resumed in the steps before, after the first
 * delete), and none may have forgotten a conversation: only sessions that never
 * had one were deleted, so lacp wrote no marker.
 */
const deleteCheck = Effect.fnUntraced(function*(logFile: string, lettaHome: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const step = "T3's own session/delete calls"
  const lines: ReadonlyArray<string> = Str.split(
    yield* fs.readFileString(logFile).pipe(Effect.mapError(fail("read lacp.log"))),
    "\n"
  )
  const requested = Arr.flatMap(lines, (line) =>
    Str.includes(line, String.raw`\"method\":\"session/delete\"`)
      ? Option.toArray(Option.fromNullishOr(captured(line, /\\"sessionId\\":\\"([^"\\]+)\\"/)))
      : [])
  if (requested.length === 0) {
    return yield* new SmokeFailed({ step, message: "T3 sent no session/delete, although lacp advertises it" })
  }
  // lacp's own log messages, from src/agent/Agent.ts: one per delete that succeeded.
  const forgot = (sessionId: string) =>
    Arr.some(lines, (line) => Str.includes(line, `message="Forgot session ${sessionId}`))
  const failed = Arr.filter(requested, (sessionId) => !forgot(sessionId))
  if (failed.length > 0 || Arr.some(lines, (line) => Str.includes(line, "Could not delete session"))) {
    return yield* new SmokeFailed({ step, message: `these deletes did not succeed: ${Arr.join(failed, ", ")}` })
  }
  const withConversation = Arr.filter(
    requested,
    (sessionId) =>
      Arr.some(lines, (line) => Str.includes(line, `message="Session ${sessionId} now has Letta conversation `))
  )
  if (withConversation.length > 0) {
    return yield* new SmokeFailed({
      step: "T3 deletes no prompted thread on its own",
      message: `T3 deleted sessions that have a conversation: ${Arr.join(withConversation, ", ")}`
    })
  }
  const directory = path.join(lettaHome, ".letta", "lacp", "sessions")
  const records = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): Array<string> => []))
  const marked = yield* Effect.filter(records, (name) =>
    fs.readFileString(path.join(directory, name)).pipe(
      Effect.map(Str.includes("\"deletedAt\"")),
      Effect.orElseSucceed(() => false)
    ))
  if (marked.length > 0) {
    return yield* new SmokeFailed({
      step: "no conversation was forgotten",
      message: `lacp marked these records as deleted: ${Arr.join(marked, ", ")}`
    })
  }
  const resumesAfter = pipe(
    Arr.findFirstIndex(lines, (line) => Str.includes(line, String.raw`\"method\":\"session/delete\"`)),
    Option.map((first) =>
      Arr.filter(lines.slice(first), (line) => Str.includes(line, String.raw`\"method\":\"session/resume\"`)).length
    ),
    Option.getOrElse(() => 0)
  )
  return `T3 sent ${requested.length} session/delete on its own, each for a session without a conversation and each `
    + `answered with success; lacp forgot no conversation (no record has deletedAt), and ${resumesAfter} `
    + "session/resume of the prompted threads came after the first delete"
})

// --- main ------------------------------------------------------------------------

const smoke = Effect.gen(function*() {
  const config = yield* SmokeConfig
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out = yield* Option.match(config.out, {
    onNone: () => fs.makeTempDirectory({ prefix: "lacp-t3-smoke-" }),
    onSome: (dir) => fs.makeDirectory(dir, { recursive: true }).pipe(Effect.as(dir))
  })
  const t3Home = path.join(out, "t3-home")
  const lettaHome = path.join(out, "letta-home")
  const project = path.join(out, "project")
  // A folder outside the project that the project also works in: T3 sends it as an additional directory.
  const second = path.join(out, "second-folder")
  for (const dir of [path.join(t3Home, "userdata"), lettaHome, project, second]) {
    yield* fs.makeDirectory(dir, { recursive: true })
  }
  yield* fs.writeFileString(path.join(project, "README.md"), "A project for the lacp smoke test.\n")

  const t3 = yield* installT3(config)
  yield* Console.log(`T3 Code ${t3.version}, lacp from ${repo}`)
  yield* Console.log(`Output: ${out}`)

  const modelPort = yield* startService({
    name: "model",
    command: node,
    args: [path.join(repo, "test", "fixtures", "scripted-model.mjs")],
    env: { SCRIPTED_MODEL_WORKER_MS: String(WORKER_MS) },
    cwd: out,
    ready: /^(\d+)$/,
    out
  })
  const logFile = path.join(out, "lacp.log")
  const modelUrl = `http://127.0.0.1:${modelPort}/v1`
  // lacp never creates agents, so the smoke test makes its own with `letta`, as a user would.
  const letta = Option.getOrElse(config.lettaPath, () => "letta")
  const lettaEnv = {
    HOME: lettaHome,
    LMSTUDIO_BASE_URL: modelUrl,
    LETTA_BASE_URL: "http://127.0.0.1:9",
    DISABLE_AUTOUPDATER: "1",
    LETTA_CODE_TELEM: "0",
    DO_NOT_TRACK: "1"
  }
  const agent = yield* run(
    "create a Letta agent",
    letta,
    ["--backend", "local", "agents", "create", "--name", "lacp-smoke", "--model", "lmstudio/mock-model"],
    lettaEnv
  )
  const agentId = yield* Schema.decodeEffect(CreatedAgent)(agent).pipe(
    Effect.mapError((error) => new SmokeFailed({ step: "create a Letta agent", message: error.message }))
  )
  const settings = t3Settings({ config, modelUrl, lettaHome, logFile, agentId: agentId.id })
  yield* fs.writeFileString(
    path.join(t3Home, "userdata", "settings.json"),
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(settings)
  )

  const t3Env = { T3CODE_HOME: t3Home, T3CODE_TELEMETRY_ENABLED: "false" }
  const pairingUrl = yield* startService({
    name: "t3",
    command: t3.binary,
    args: ["serve", "--port", String(config.port), "--host", "127.0.0.1", project],
    env: t3Env,
    cwd: project,
    ready: /Pairing URL: (\S+)/,
    out
  })
  yield* run(
    "add the project to T3 Code",
    t3.binary,
    ["project", "add", "--title", "lacp-smoke", "--track", second, project],
    t3Env
  )

  const browser = yield* launchBrowser(config.browser)
  const page = yield* ui("open a page", () => browser.newPage({ viewport: { width: 1400, height: 900 } }))
  const base = `http://127.0.0.1:${config.port}/`
  const results = yield* Effect.gen(function*() {
    yield* pair(page, pairingUrl)
    yield* finishSetup(page)
    const reported = yield* reportCheck(page, base, out)
    const stopped = yield* stopCheck(page, base, out)
    // In the thread the stop check left open.
    const resumed = yield* resumeCheck(page, out, logFile)
    const retried = yield* retryCheck(page, base, out)
    const asked = yield* questionCheck(page, base, out, logFile)
    // Before the context window shrinks: a fork keeps its source's model settings.
    const forked = yield* forkCheck(page, base, out, logFile, lettaHome)
    const rooted = yield* rootsCheck(page, base, out, logFile, second)
    const pictured = yield* imageCheck(page, base, out, logFile)
    // Last, so that only this thread's conversation gets the small window (the agent's default for new ones).
    const windowSettings = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      context_window_limit: COMPACTION_WINDOW
    }).pipe(Effect.mapError(fail("give the agent a small context window")))
    const compacted = yield* compactionCheck(
      page,
      base,
      out,
      logFile,
      run(
        "give the agent a small context window",
        letta,
        ["--backend", "local", "model", "set", "--agent", agentId.id, "--model-settings", windowSettings],
        lettaEnv
      )
    )
    // In the thread the compaction check left open.
    const resumedCompacted = yield* resumeCompactedCheck(page, out, logFile, compacted.prompts)
    // Eight threads got a conversation with their first prompt; the resumed ones keep theirs. The fork's
    // conversation is a copy Letta made, not one a first prompt created.
    return [
      reported,
      stopped,
      resumed,
      retried,
      asked,
      compacted.result,
      resumedCompacted,
      yield* conversationCheck(logFile, 8),
      yield* deleteCheck(logFile, lettaHome),
      forked,
      rooted,
      pictured
    ]
  }).pipe(Effect.tapError(() => screenshot(page, path.join(out, "failure.png")).pipe(Effect.ignore)))
  for (const result of results) yield* Console.log(`✓ ${result}`)
  yield* Console.log(`Screenshots, lacp.log, t3.log and model.log are in ${out}`)
}).pipe(
  Effect.scoped,
  Effect.tapError((error) =>
    Console.error(error._tag === "SmokeFailed" ? `✗ ${error.step}: ${error.message}` : `✗ ${String(error)}`)
  )
)

smoke.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain({ disableErrorReporting: true }))
