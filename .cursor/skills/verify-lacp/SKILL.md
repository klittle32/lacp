---
name: verify-lacp
description: "Drive and prove lacp behavior over ACP stdio (and optional T3 smoke / real Letta e2e). Use when verifying lacp changes, before merge, or after ACP/Letta protocol edits."
---

# Verify lacp

`lacp` is an Agent Client Protocol server for Letta Code. A user does not open a web UI for lacp itself: an ACP host (Zed, T3 Code, …) spawns `lacp` and talks JSON-RPC over **stdio**. lacp then talks to the host's Letta Code App Server over WebSocket.

This skill is the maintained way to launch a verification instance, check it, drive a mapped feature the way a client would, capture evidence, and clean up. Prefer the repo's existing harnesses; do not invent a second stack.

## Surfaces

| Surface                         | When to use                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ACP + FakeLetta** (default)   | Always available. Vitest + `test/helpers/AcpClient.ts` + `test/helpers/FakeLetta.ts` run the real `AcpServer`/`Agent` with an in-memory Letta boundary. |
| **`lacp doctor` / stdio serve** | Proves the built CLI and Letta discovery. Needs a real `letta` on PATH (or `LACP_LETTA_PATH`).                                                          |
| **`LACP_E2E_LETTA` e2e**        | Real Letta Code offline deterministic backend. Opt-in: `LACP_E2E_LETTA="$(command -v letta)" npm test`.                                                 |
| **`npm run smoke:t3`**          | Real T3 Code + Chrome against this checkout. Optional; needs browser + Letta local backend + scripted model.                                            |

Primary verification surface for day-to-day proofs: **ACP + FakeLetta**. Treat real Letta and T3 smoke as higher tiers; never claim those tiers passed when only FakeLetta ran.

## Launch

From the repo root:

```sh
npm install
npm run build
node dist/main.js --version
```

Ready means `node dist/main.js --version` prints the package version (for example `0.6.1`). That is the binary an editor would spawn.

There is no long-lived HTTP server for lacp. For FakeLetta drives, Vitest starts the server in-process (queues stand in for stdio). For a real stdio child, spawn only what this run created:

```sh
node dist/main.js --auth local --log-file "$EVIDENCE/lacp.log"
```

stdin/stdout are the ACP channel. Never write logs to stdout; use stderr or `LACP_LOG_FILE`.

Scratch state (disposable home/project dirs for real-Letta tiers) goes under:

```text
$VERIFY_SCRATCH_DIR   # default: /tmp/lacp-verify-<run-id>
```

Evidence (must survive cleanup) goes under:

```text
$VERIFY_EVIDENCE_DIR  # default: .cursor/skills/verify-lacp/evidence/<run-id>
```

Or run the helper, which creates both and writes a summary:

```sh
npm run verify:lacp -- prove --feature open-session
```

## Doctor

Read-only check that the instance is worth driving:

```sh
npm run verify:lacp -- doctor
# or
node dist/main.js doctor
```

Expect on success (real Letta installed):

- stdout starts with `lacp <version>`
- lines for `auth:`, `agent:`, `max ACP version:`, `letta:`, `runtime:`, `app server: OK`
- exit code `0`

Without Letta Code, doctor exits non-zero with `LettaNotFound` on stderr. That is expected in bare CI. Record it as **unverified real-Letta path**, then continue with FakeLetta drives. Do not pretend doctor passed.

Also confirm the build identity:

```sh
node dist/main.js --version
```

Never drive a `lacp` process you did not start in this verification run.

## Drive

### Harness: FakeLetta + AcpClient (default)

Recipe:

1. Ensure deps are installed (`npm install`).
2. Pick a feature file under `.cursor/skills/verify-lacp/features/`.
3. Run the exact Vitest filter that feature names (or the helper):

```sh
npm run verify:lacp -- drive --feature open-session
# equivalent:
npx vitest run test/sessions.test.ts -t "opens a session without creating anything in Letta"
```

Stable handles are ACP JSON-RPC methods and Letta command types, not UI selectors:

- Client → agent: `initialize`, `session/new`, `session/prompt`, `session/set_config_option`, `session/close`, `session/delete`, `session/fork`, …
- Agent → client: `session/update`, `session/request_permission`, elicitation forms (v2)
- FakeLetta commands: `runtime_start`, `input`, …

Helpers already in the repo (import from tests; do not reimplement):

- `test/helpers/AcpClient.ts` — `start`, `setupV2`, `initializeHybrid`, `text`, `idle`, …
- `test/helpers/FakeLetta.ts` — `Fake.make`, `emit`, `waitFor`, …
- `test/helpers/E2eProcess.ts` — real-Letta agent create / fixtures when `LACP_E2E_LETTA` is set

### Harness: real Letta e2e (optional)

```sh
LACP_E2E_LETTA="$(command -v letta)" npm test -- test/e2e.test.ts
```

Uses Letta's offline deterministic backend (no network account). Skip and document when `letta` is missing.

### Harness: T3 smoke (optional)

```sh
npm run smoke:t3
```

Drives T3's web UI in Chrome. Evidence lands in the directory the script prints (`T3_SMOKE_OUT` to choose it). Skip when Chrome/Letta are unavailable.

## Evidence

For every proof, capture:

| Artifact                                                      | Contents                                                                     |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `summary.md`                                                  | Feature id, harness used (FakeLetta / e2e / t3), pass/fail, unverified steps |
| `doctor.stdout.txt` / `doctor.stderr.txt` / `doctor.exit.txt` | Doctor result (or explicit skip)                                             |
| `<feature>.vitest.txt`                                        | Vitest output for the driven filter                                          |
| `<feature>.status.txt`                                        | `pass` or `fail`                                                             |
| `env.md`                                                      | Node version, whether `letta` was on PATH, commands run                      |

Proof standards:

- Exercise the real ACP path through `AcpServer` / `Agent`, not internal setters that skip the wire.
- Capture the action and the resulting state (for example: `session/new` then assert no `runtime_start`, then `session/prompt` then assert `runtime_start` / `input`).
- FakeLetta is the production-shaped boundary for Letta in unit/integration tests — allowed. Do not claim "real Letta" when FakeLetta answered.
- Mocks only at that boundary (or the scripted model / MCP fixtures the repo already ships).

Default evidence root: `.cursor/skills/verify-lacp/evidence/<run-id>/` (gitignored). Cleanup must not delete it.

## Cleanup

```sh
npm run verify:lacp -- cleanup --run-id <run-id>
```

Cleanup removes only scratch under `/tmp/lacp-verify-<run-id>` (and any child processes the helper started for that run). It never deletes `.cursor/skills/verify-lacp/evidence/`. Never kill by process name (`pkill lacp`); kill only PIDs recorded for this run.

After a failed iteration, run cleanup for that run-id before retrying so ports and temp homes are not left behind.

## Helpers

| Command                                        | Purpose                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run verify:lacp -- prove --feature <id>`  | Build check, doctor, drive one feature, write evidence, leave evidence in place |
| `npm run verify:lacp -- doctor`                | Doctor only; writes under a new evidence run                                    |
| `npm run verify:lacp -- drive --feature <id>`  | Drive only (assumes install); appends to `--run-id` when given                  |
| `npm run verify:lacp -- cleanup --run-id <id>` | Remove scratch for that run                                                     |

Implementation: `scripts/verify-lacp.ts` (Effect). Feature recipes: `.cursor/skills/verify-lacp/features/`.

## Feature map

See [features/README.md](features/README.md). Drive one mapped feature per proof run; keep the map honest with `/maintain-verification-skill` as lacp changes.
