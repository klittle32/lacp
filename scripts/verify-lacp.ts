/**
 * Verification helper for `.cursor/skills/verify-lacp/`.
 *
 *   npm run verify:lacp -- prove --feature open-session
 *   npm run verify:lacp -- doctor
 *   npm run verify:lacp -- drive --feature permissions
 *   npm run verify:lacp -- cleanup --run-id <id>
 *
 * Evidence survives cleanup under `.cursor/skills/verify-lacp/evidence/<run-id>/`.
 * Scratch under `/tmp/lacp-verify-<run-id>/` is removed by cleanup.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import {
  Array as Arr,
  Clock,
  Config,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Schema,
  Stream,
  String as Str
} from "effect"
import { Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

class VerifyFailed extends Schema.TaggedError<VerifyFailed, { readonly brand: unique symbol }>()("VerifyFailed", {
  message: Schema.String
}) {}

const featureIds = ["doctor", "open-session", "permissions", "session-delete", "session-fork"] as const
type FeatureId = (typeof featureIds)[number]

interface FeatureDrive {
  readonly file: string
  readonly filter: string
}

const drives: Record<Exclude<FeatureId, "doctor">, FeatureDrive> = {
  "open-session": {
    file: "test/sessions.test.ts",
    filter: "opens a session without creating anything in Letta"
  },
  permissions: {
    file: "test/turn-diagnostics.test.ts",
    filter: "an approval and a tool call are waits of the turn"
  },
  "session-delete": {
    file: "test/session-delete.test.ts",
    filter: "session/delete is advertised to v2 clients only"
  },
  "session-fork": {
    file: "test/session-fork.test.ts",
    filter: "session/fork is advertised to v2 clients only"
  }
}

const forceKillAfter = "2 seconds"

const repoRoot = Effect.gen(function*() {
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  return path.dirname(path.dirname(script))
})

const newRunId = Effect.gen(function*() {
  const now = yield* DateTime.now
  const millis = yield* Clock.currentTimeMillis
  const stamp = pipe(
    DateTime.formatIso(now),
    Str.replaceAll(":", "-"),
    Str.replaceAll(".", "-")
  )
  return `run-${stamp}-${millis % 100000}`
})

const resolveRunId = (runIdOption: Option.Option<string>) =>
  Option.match(runIdOption, {
    onNone: () => newRunId,
    onSome: (id) => Effect.succeed(id)
  })

const pathsFor = Effect.fnUntraced(function*(runId: string) {
  const path = yield* Path.Path
  const root = yield* repoRoot
  const evidenceOverride = yield* Config.option(Config.String("VERIFY_EVIDENCE_DIR"))
  const scratchOverride = yield* Config.option(Config.String("VERIFY_SCRATCH_DIR"))
  const evidence = Option.getOrElse(
    evidenceOverride,
    () => path.join(root, ".cursor/skills/verify-lacp/evidence", runId)
  )
  const scratch = Option.getOrElse(scratchOverride, () => path.join("/tmp", `lacp-verify-${runId}`))
  return { root, evidence, scratch, runId }
})

const ensureDirs = Effect.fnUntraced(function*(dirs: { readonly evidence: string; readonly scratch: string }) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dirs.evidence, { recursive: true })
  yield* fs.makeDirectory(dirs.scratch, { recursive: true })
})

const writeText = Effect.fnUntraced(function*(file: string, body: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(file, body)
})

const runCaptured = Effect.fnUntraced(function*(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> = {}
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd,
      env,
      extendEnv: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      forceKillAfter
    })
  )
  const [stdout, stderr, code] = yield* Effect.all([
    handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
    handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
    handle.exitCode
  ], { concurrency: "unbounded" })
  return { stdout, stderr, code }
}, Effect.scoped)

const whichLetta = Effect.gen(function*() {
  const pathEnv = yield* Config.String("PATH").pipe(Config.withDefault(""))
  const result = yield* runCaptured("sh", ["-c", "command -v letta || true"], "/", { PATH: pathEnv })
  const found = Str.trim(result.stdout)
  return found === "" ? Option.none<string>() : Option.some(found)
})

const writeEnv = Effect.fnUntraced(function*(evidence: string, root: string, commands: ReadonlyArray<string>) {
  const path = yield* Path.Path
  const letta = yield* whichLetta
  const node = yield* runCaptured(process.execPath, ["--version"], root)
  const lines = [
    `# verify-lacp environment`,
    "",
    `- node: ${Str.trim(node.stdout)}`,
    `- letta on PATH: ${Option.getOrElse(letta, () => "(none)")}`,
    `- repo: ${root}`,
    "",
    "## Commands",
    "",
    ...Arr.map(commands, (c) => `- \`${c}\``),
    ""
  ]
  yield* writeText(path.join(evidence, "env.md"), Arr.join(lines, "\n"))
})

const ensureBundle = Effect.fnUntraced(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const entry = path.join(root, "dist", "main.js")
  if (yield* fs.exists(entry)) {
    const version = yield* runCaptured(process.execPath, [entry, "--version"], root)
    if (version.code === 0) return entry
  }
  const built = yield* runCaptured("npm", ["run", "build"], root)
  if (built.code !== 0) {
    return yield* new VerifyFailed({
      message: `npm run build failed:\n${built.stderr}\n${built.stdout}`
    })
  }
  return entry
})

const runDoctor = Effect.fnUntraced(function*(root: string, evidence: string, lacp: string) {
  const path = yield* Path.Path
  const result = yield* runCaptured(process.execPath, [lacp, "doctor"], root)
  yield* writeText(path.join(evidence, "doctor.stdout.txt"), result.stdout)
  yield* writeText(path.join(evidence, "doctor.stderr.txt"), result.stderr)
  yield* writeText(path.join(evidence, "doctor.exit.txt"), `${result.code}\n`)
  const lettaMissing = Str.includes(result.stderr, "LettaNotFound") || Str.includes(result.stdout, "LettaNotFound")
  return {
    code: result.code,
    lettaMissing,
    ok: result.code === 0
  }
})

/** Prints the doctor's verdict. Only a missing Letta install is a failure the run records and survives. */
const doctorVerdict = Effect.fnUntraced(function*(
  doctor: { readonly ok: boolean; readonly lettaMissing: boolean },
  evidence: string
) {
  yield* Console.log(
    doctor.ok ? "doctor: pass" : doctor.lettaMissing ? "doctor: LettaNotFound (recorded)" : "doctor: fail"
  )
  if (!doctor.ok && !doctor.lettaMissing) {
    return yield* new VerifyFailed({ message: `doctor failed; see ${evidence}` })
  }
  return yield* Effect.void
})

const runDrive = Effect.fnUntraced(function*(root: string, evidence: string, feature: Exclude<FeatureId, "doctor">) {
  const path = yield* Path.Path
  const drive = drives[feature]
  const args = ["vitest", "run", drive.file, "-t", drive.filter]
  const result = yield* runCaptured("npx", args, root)
  const status: "pass" | "fail" = result.code === 0 ? "pass" : "fail"
  yield* writeText(path.join(evidence, `${feature}.vitest.txt`), `${result.stdout}\n${result.stderr}`)
  yield* writeText(path.join(evidence, `${feature}.status.txt`), `${status}\n`)
  return { status, code: result.code, filter: drive.filter, file: drive.file } as const
})

const writeSummary = Effect.fnUntraced(function*(options: {
  readonly evidence: string
  readonly runId: string
  readonly feature: FeatureId
  readonly doctorOk: boolean
  readonly lettaMissing: boolean
  readonly driveStatus: Option.Option<"pass" | "fail">
  readonly harness: string
  readonly commands: ReadonlyArray<string>
}) {
  const path = yield* Path.Path
  const when = DateTime.formatIso(yield* DateTime.now)
  const driveLine = Option.match(options.driveStatus, {
    onNone: () => "- drive: (not run)",
    onSome: (status) => `- drive: ${status}`
  })
  const unverified = options.lettaMissing
    ? [
      "- Real Letta `lacp doctor` App Server check (Letta Code not installed / not on PATH).",
      "- `LACP_E2E_LETTA` end-to-end suite.",
      "- `npm run smoke:t3` T3 Code UI smoke."
    ]
    : options.doctorOk
    ? [
      "- `LACP_E2E_LETTA` end-to-end suite (not run in this prove).",
      "- `npm run smoke:t3` T3 Code UI smoke (not run in this prove)."
    ]
    : [
      "- Real Letta `lacp doctor` failed for a reason other than a recorded missing install; inspect doctor.stderr.txt.",
      "- `LACP_E2E_LETTA` end-to-end suite.",
      "- `npm run smoke:t3` T3 Code UI smoke."
    ]
  const lines = [
    `# verify-lacp proof`,
    "",
    `- run-id: \`${options.runId}\``,
    `- when: ${when}`,
    `- feature: \`${options.feature}\``,
    `- harness: ${options.harness}`,
    `- doctor: ${options.doctorOk ? "pass" : options.lettaMissing ? "skipped (LettaNotFound)" : "fail"}`,
    driveLine,
    "",
    "## Unverified steps",
    "",
    ...unverified,
    "",
    "## Commands",
    "",
    ...Arr.map(options.commands, (c) => `- \`${c}\``),
    ""
  ]
  yield* writeText(path.join(options.evidence, "summary.md"), Arr.join(lines, "\n"))
})

const prove = Effect.fnUntraced(function*(feature: FeatureId, runIdOption: Option.Option<string>) {
  const runId = yield* resolveRunId(runIdOption)
  const dirs = yield* pathsFor(runId)
  yield* ensureDirs(dirs)
  const commands: Array<string> = []
  const lacp = yield* ensureBundle(dirs.root)
  commands.push("npm run build (if dist/main.js missing)", `${process.execPath} ${lacp} --version`)
  const doctor = yield* runDoctor(dirs.root, dirs.evidence, lacp)
  commands.push(`${process.execPath} ${lacp} doctor`)
  let driveStatus = Option.none<"pass" | "fail">()
  let harness = "doctor-only"
  if (feature !== "doctor") {
    harness = "FakeLetta + AcpClient (vitest)"
    const driven = yield* runDrive(dirs.root, dirs.evidence, feature)
    driveStatus = Option.some(driven.status)
    commands.push(`npx vitest run ${driven.file} -t "${driven.filter}"`)
    if (driven.status === "fail") {
      yield* writeSummary({
        evidence: dirs.evidence,
        runId,
        feature,
        doctorOk: doctor.ok,
        lettaMissing: doctor.lettaMissing,
        driveStatus,
        harness,
        commands
      })
      yield* writeEnv(dirs.evidence, dirs.root, commands)
      yield* Console.log(`Evidence: ${dirs.evidence}`)
      return yield* new VerifyFailed({ message: `feature ${feature} failed; see ${dirs.evidence}` })
    }
  }
  yield* writeSummary({
    evidence: dirs.evidence,
    runId,
    feature,
    doctorOk: doctor.ok,
    lettaMissing: doctor.lettaMissing,
    driveStatus,
    harness,
    commands
  })
  yield* writeEnv(dirs.evidence, dirs.root, commands)
  yield* Console.log(`run-id: ${runId}`)
  yield* Console.log(`evidence: ${dirs.evidence}`)
  yield* Console.log(`scratch: ${dirs.scratch}`)
  return yield* feature === "doctor"
    ? doctorVerdict(doctor, dirs.evidence)
    : Console.log(`feature ${feature}: pass (harness FakeLetta)`)
})

const driveOnly = Effect.fnUntraced(function*(feature: FeatureId, runIdOption: Option.Option<string>) {
  if (feature === "doctor") {
    return yield* new VerifyFailed({ message: "use the doctor subcommand (or prove --feature doctor)" })
  }
  const runId = yield* resolveRunId(runIdOption)
  const dirs = yield* pathsFor(runId)
  yield* ensureDirs(dirs)
  const driven = yield* runDrive(dirs.root, dirs.evidence, feature)
  yield* writeEnv(dirs.evidence, dirs.root, [`npx vitest run ${driven.file} -t "${driven.filter}"`])
  yield* writeSummary({
    evidence: dirs.evidence,
    runId,
    feature,
    doctorOk: false,
    lettaMissing: true,
    driveStatus: Option.some(driven.status),
    harness: "FakeLetta + AcpClient (vitest)",
    commands: [`npx vitest run ${driven.file} -t "${driven.filter}"`]
  })
  yield* Console.log(`evidence: ${dirs.evidence}`)
  if (driven.status === "fail") {
    return yield* new VerifyFailed({ message: `feature ${feature} failed; see ${dirs.evidence}` })
  }
  return yield* Effect.void
})

const doctorOnly = Effect.fnUntraced(function*(runIdOption: Option.Option<string>) {
  const runId = yield* resolveRunId(runIdOption)
  const dirs = yield* pathsFor(runId)
  yield* ensureDirs(dirs)
  const lacp = yield* ensureBundle(dirs.root)
  const doctor = yield* runDoctor(dirs.root, dirs.evidence, lacp)
  yield* writeEnv(dirs.evidence, dirs.root, [`${process.execPath} ${lacp} doctor`])
  yield* writeSummary({
    evidence: dirs.evidence,
    runId,
    feature: "doctor",
    doctorOk: doctor.ok,
    lettaMissing: doctor.lettaMissing,
    driveStatus: Option.none(),
    harness: "lacp doctor",
    commands: [`${process.execPath} ${lacp} doctor`]
  })
  yield* Console.log(`evidence: ${dirs.evidence}`)
  yield* doctorVerdict(doctor, dirs.evidence)
})

const cleanup = Effect.fnUntraced(function*(runId: string) {
  const fs = yield* FileSystem.FileSystem
  const dirs = yield* pathsFor(runId)
  yield* fs.remove(dirs.scratch, { recursive: true, force: true })
  yield* Console.log(`removed scratch: ${dirs.scratch}`)
  yield* Console.log(`kept evidence: ${dirs.evidence}`)
})

const runIdFlag = Flag.String("run-id").pipe(
  Flag.withDescription("Evidence/scratch run id (default: new run-*)"),
  Flag.optional
)

const featureFlag = Flag.Literals("feature", featureIds).pipe(
  Flag.withDescription("Feature id from .cursor/skills/verify-lacp/features/")
)

const proveCmd = Command.make(
  "prove",
  { feature: featureFlag, runId: runIdFlag },
  ({ feature, runId }) => prove(feature, runId)
).pipe(Command.withDescription("Build check, doctor, drive one feature, write evidence"))

const doctorCmd = Command.make("doctor", { runId: runIdFlag }, ({ runId }) => doctorOnly(runId)).pipe(
  Command.withDescription("Run lacp doctor and capture evidence")
)

const driveCmd = Command.make(
  "drive",
  { feature: featureFlag, runId: runIdFlag },
  ({ feature, runId }) => driveOnly(feature, runId)
).pipe(Command.withDescription("Drive one mapped FakeLetta feature"))

const cleanupCmd = Command.make(
  "cleanup",
  {
    runId: Flag.String("run-id").pipe(
      Flag.withDescription("Run id whose scratch directory should be removed")
    )
  },
  ({ runId }) => cleanup(runId)
).pipe(Command.withDescription("Remove scratch for a run; never deletes evidence"))

const root = Command.make("verify-lacp").pipe(
  Command.withDescription("Verification helper for the verify-lacp skill"),
  Command.withSubcommands([proveCmd, doctorCmd, driveCmd, cleanupCmd])
)

Command.run(root, { version: "1" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)
