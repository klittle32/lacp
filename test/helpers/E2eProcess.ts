/**
 * Process boundary for the Letta end-to-end harness.
 *
 * `node:child_process` stays here on purpose. The suite spawns the real `letta`
 * binary and a one-shot model fixture whose first stdout chunk is its port.
 * `effecttsgo/node-builtin-import` maps the module to `ChildProcess`; that
 * client does not cover this handshake. See the override in `.oxlintrc.json`.
 */
import { assert } from "@effect/vitest"
import { Effect, Schema, String as Str } from "effect"
import { spawn, spawnSync } from "node:child_process"

const CreatedAgent = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

export const bunAvailable = spawnSync("bun", ["--version"]).status === 0

/** Letta's offline deterministic backend, or a model endpoint on the local backend. */
export type Backend = { readonly _tag: "Deterministic" } | { readonly _tag: "Model"; readonly lmStudioUrl: string }

/** Runs a fixture that serves HTTP on a free port and prints the port, and returns its origin. */
export const serveFixture = (script: string) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly kill: () => void }>((resume) => {
      const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] })
      child.stdout.once(
        "data",
        (port) =>
          resume(Effect.succeed({ url: `http://127.0.0.1:${Str.trim(String(port))}`, kill: () => child.kill() }))
      )
    }),
    (served) => Effect.sync(served.kill)
  ).pipe(Effect.map((served) => served.url))

/** Serves the scripted model and returns its base URL. */
export const serveScriptedModel = (script: string) => Effect.map(serveFixture(script), (origin) => `${origin}/v1`)

/** Makes an agent with `letta` itself, as a user would: lacp never creates them. */
export const createAgent = (letta: string | undefined, env: Record<string, string>, cwd: string, backend: Backend) => {
  const made = spawnSync(letta ?? "letta", [
    "--backend",
    "local",
    "agents",
    "create",
    "--name",
    "lacp-e2e",
    ...(backend._tag === "Model" ? ["--model", "lmstudio/mock-model"] : [])
  ], { cwd, env, encoding: "utf8" })
  assert.strictEqual(made.status, 0, made.stderr)
  return Effect.runSync(Schema.decodeEffect(CreatedAgent)(made.stdout)).id
}

/**
 * Gives an agent a small context window, so that a few long prompts make
 * Letta Code compact the conversation.
 */
export const setContextWindow = (
  letta: string | undefined,
  env: Record<string, string>,
  cwd: string,
  agentId: string,
  tokens: number
) => {
  const settings = Effect.runSync(
    Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ context_window_limit: Schema.Int })))({
      context_window_limit: tokens
    })
  )
  const set = spawnSync(
    letta ?? "letta",
    ["--backend", "local", "model", "set", "--agent", agentId, "--model-settings", settings],
    { cwd, env, encoding: "utf8" }
  )
  assert.strictEqual(set.status, 0, set.stderr)
}
