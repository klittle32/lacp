# 0003: Durable recovery with Effect workflows and SQLite

- Status: assessment (changes no behavior in `src/`)
- Date: 2026-12-14
- Issue: #2

## Recommendation

**Defer the Effect workflow engine. If anything is built, build the small journal: one optional field on the
session record that lacp already writes.** And be clear about what that journal is for. It does not recover a
turn. It lets a restarted lacp say "this turn was cut off, its outcome is unknown" where today it says nothing
or says `completed`.

The reasons, each backed by a section below:

1. Letta already does the two things a durable prompt would be for. It stores the prompt before the model runs,
   and it refuses a second prompt with the same `client_message_id`, also after its own process was killed
   (observed).
2. There is nothing left running to reattach to. lacp starts the Letta App Server as a child, and that child was
   dead within 1.5 seconds of lacp being killed in every run (observed). A workflow suspended on "the turn
   finished" wakes up in a world where the turn's process is gone.
3. The failures that do happen today are not "lacp forgot". They are "lacp reports something untrue" (a tool
   call shown as `completed` that never ran) and "Letta re-runs a prompt on its own". A workflow engine fixes
   neither. The first is a replay bug in `src/`. The second is Letta's behaviour.
4. The engine has real cost: 265 kB more bundle (+43%), a SQLite file whose rows are never deleted, an API
   marked unstable that changed in patch releases, and it is unsafe when two lacp processes share one database
   (observed: the second process ran the first one's unfinished step and sent the prompt again).

Recovering an in-flight turn for real needs a Letta App Server that outlives lacp. That is a different project
(see [Process lifetime](#process-lifetime)).

## How to read this document

Every claim carries one of three labels.

- **Observed**: I ran it and saw it. Environment: Letta Code 0.34.98, local backend, the scripted model from
  `test/fixtures/scripted-model.mjs`, throwaway homes, macOS, Node 26.15.0 unless another version is named.
- **Read**: read in source, a changelog or an issue. Not run.
- **Assumed**: neither. Listed again under [Assumptions](#assumptions).

Counts are small. Most fault cases were run once to three times. Where a number matters it is given.

## Ownership map

"Authoritative" means: if lacp's copy and this copy disagree, this copy wins.

| Fact                                 | Authoritative today                                                                  | lacp's copy today                                      | Minimum local record                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Session to conversation mapping      | lacp. Letta does not know ACP session ids (read)                                     | `SessionIds` record on disk                            | Already there                                                                         |
| Submitted prompt                     | Letta: the stored user row, and the dedup table for one hour (observed)              | `promptIds` in the record, written after Letta accepts | Already there. A missing entry is repaired by Letta's dedup (observed)                |
| Turn accepted, running, finished     | Letta's loop status while its server lives. After a kill: the stored rows (observed) | In memory only (`Turn` phases)                         | One "a turn is open" marker, cleared when the turn ends                               |
| Run and message correlation          | Letta (`client_message_ids_by_run_id`, row `otid`) (read, and seen in frames)        | In memory only                                         | None. It is only useful while the server that issued the run ids lives                |
| Outstanding background worker report | Nobody after a kill. The report never arrived in 20 s (observed)                     | In memory only                                         | A count or list of workers owed, so the loss can be named                             |
| Pending approval                     | The live Letta server process. Gone when the connection closes (observed)            | In memory only                                         | None that helps. Covered by the open-turn marker                                      |
| In-flight editor MCP tool call       | The editor runs it; Letta stores the request row but no result (observed)            | In memory only                                         | None that helps. The side effect cannot be undone or confirmed. Covered by the marker |
| Told workspace roots                 | lacp                                                                                 | `toldDirectories` in the record                        | Already there                                                                         |

Where the worker report lives before it is delivered (the worker process, the App Server, or a store) was not
determined. Only the outcome was observed.

## What Letta does (observed against a real `letta server`)

Driven directly over WebSocket, without lacp, so the result is Letta's own.

- **Deduplication is real and survives a restart.** The same `client_message_id` sent twice gets
  `input_accepted` with `duplicate_owner_live: false` the second time, no frames and no new row. This held
  after `SIGKILL` of the server and a new server on the same home, both for a finished prompt and for one that
  was interrupted. The table is a file, `state/<hash>/input-dispositions-v2.json`, in the Letta home.
- **The dedup entry expires.** Each entry had `expiresAt - acceptedAt` of 3,600,000 ms, one hour. This was
  read from the file. I did not wait an hour to see a late retry run twice.
- **Connection closed, server alive:** the turn keeps running and its answer is stored. A second connection
  gets `turn_finished` but not the answer text as a stream. It has to read history.
- **Server killed during a model call:** the user row is stored. Nothing happens until a client sends
  `runtime_start`. Then Letta re-runs the prompt by itself: a second user row with the same `otid`, an answer,
  `turn_finished`. No client asked for that.
- **Approval pending, connection closed, server alive:** the approval is gone. The loop reports
  `WAITING_ON_INPUT`. No `control_request` comes on reconnect, although lacp's `recover_approvals: true` was
  sent. An answer to the old request id is ignored. The next prompt adds a tool return "User interrupted the
  stream" and runs normally.
- **Approval pending, server killed:** on `runtime_start` Letta closes the stale tool call, re-runs the
  prompt, and asks again with a new request id.
- **One unexplained loss.** In one run a finished answer about 1 to 2 seconds old was missing after `SIGKILL`.
  A second run that waited 3 seconds kept it. Not pinned down.

## What breaks today when lacp is killed

`SIGKILL` to lacp, then a new lacp on the same home, ACP v2 unless stated. Two of these cases are kept as
tests in `spike/durable/test/baseline.test.ts`.

| Killed when                                       | Client sees after `session/resume`                                                                         | Letta ends with                             | Handled today?                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------- |
| Before the prompt reached Letta                   | Empty session. A keyed retry runs once                                                                     | Nothing                                     | Yes                                                       |
| After Letta accepted, model running               | Replay, then Letta re-runs unasked: `running`, the answer, `idle`. A keyed retry returns the same id       | Two user rows with one `otid`, one answer   | Yes. The prompt was replayed twice until #40 (bug 1)      |
| After accept, before `promptIds` was written      | A keyed retry reaches Letta and is deduplicated. lacp logs "Letta already has the prompt"                  | One prompt                                  | Yes (record edited by hand to stand in for this window)   |
| After the answer                                  | Complete replay. Retry swallowed                                                                           | Complete                                    | Yes                                                       |
| Approval pending                                  | Tool call `pending`, then `completed`, though it never ran. `idle`. No new permission request in 10 s      | Rows end at the approval request. No re-run | **No.** The turn is dead and the client is told otherwise |
| Editor MCP tool running, side effect already done | Tool call `pending`, then `completed`. `idle`. The side effect happened exactly once and did not repeat    | Rows end at the approval request. No re-run | **No.** Same as above                                     |
| Background worker outstanding                     | Replay ends at "Started a worker; it will report back." `idle`. No report in 20 s                          | No report row                               | **No.** The report is lost and nothing says so            |
| ACP v1, model running                             | `session/load` replays, Letta re-runs, the answer arrives outside any prompt. Re-sending runs it **again** | Two answers                                 | **No.** v1 has no idempotency key                         |

Other things observed:

- A graceful stop (stdin closed mid-turn) took 2,805 ms, exited with code 0, and left the same state as a kill.
- In the three "No" rows of v2, a keyed retry is answered as "already inserted" and nothing runs. That is
  correct for deduplication, and it also means the client has no way to learn that the turn is dead.
- Killing lacp during an approval did not trigger Letta's re-run. Killing the Letta server directly during an
  approval did. I did not find out why the two differ.

So against the issue's three goals:

- **Do not submit twice:** already met on v2 by Letta's dedup plus `promptIds`, for one hour. Not met on v1.
- **Do not falsely complete a turn:** not met. This is replay reporting `completed`, see [bugs](#bugs-found-in-src).
- **Do not lose a worker report:** not met, and no local record can bring the report back. A record can only
  say that one was owed.

## Candidate A: Effect workflows on SQLite

In `spike/durable/src/Workflow.ts`, `worker.ts` and `test/workflow.test.ts`. Real `ClusterWorkflowEngine`,
`SingleRunner` and a SQLite file. Letta is stood in for by `Remote.ts`, a file-backed fake that keeps only the
contract measured above (dedup by id, lookup after restart).

The workflow: one activity `submit`, then wait on a `DurableDeferred` that a poller completes when the remote
reports the turn finished.

### Observed (6 tests, all pass)

| Case                                              | Result                                                                            |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| Graceful stop while suspended, second engine      | Finishes. Prompt sent once                                                        |
| `SIGKILL` while suspended, new process            | Finishes without resending. 371 to 376 ms from start to result                    |
| `SIGKILL` inside the `submit` activity            | The new process **sends again**. Only the remote's dedup prevents a double run    |
| Two processes on one database file                | The second runs the first's unfinished activity. Senders were `A, B`, 3 runs of 3 |
| Upstream #9357 (scope not released on suspension) | Fixed: acquired twice, released twice                                             |
| Upstream #9442 (start and stop hang)              | Fixed: twenty cold start and stop cycles, 2 to 7 ms each                          |

- Cold start to suspension and stop: 107 to 120 ms. Restart to result and stop: 58 to 63 ms.
- These timings use poll intervals of 25 to 200 ms set by the spike. The default
  `entityMessagePollInterval` is 10 s (read), so with defaults a restarted workflow could wait that long.
- An earlier variant: a live process did not pick up a dead process's hung activity within 5 s (3 of 3).
- A database written by Effect 4.0.5 with a suspended workflow was opened by 4.2.1. Migrations 4 to 6 ran and
  the turn finished without resending (one run).
- The database is 98,304 bytes after one turn, with six tables and three message rows per turn. Payloads are
  plain JSON, so a prompt put in a payload is stored in clear text.

### Cost

- **Lines:** 269 in `src` (Workflow 113, worker 43, Remote 113), 255 of tests.
- **Dependency:** `@effect/sql-sqlite-node` 4.2.1. It uses Node's built-in `node:sqlite`, has no native module
  and only `effect` as a peer (read in its `package.json`). 596 kB unpacked.
- **Node:** the bundled worker ran on Node 22.24.0, 24.24.0 and 26.15.0. On Node 22 every start prints
  `ExperimentalWarning: SQLite is an experimental feature` to stderr.
- **Bundle,** same rolldown settings as `scripts/build.ts`: `main.js` 610,965 bytes today, 876,146 bytes with
  the workflow stack. Gzipped 184,047 to 259,267. `--version` median 71 ms to 86 ms.
- **Migrations:** the engine owns them and applied them on open. lacp would have no say in their timing.
- **Debugging:** you read `cluster_messages` and `cluster_replies` with a SQLite client. There is no public
  API to list, inspect or purge executions (read, upstream #11817), so lacp would keep its own index of
  execution ids, which is a journal again.
- **Config:** `effect/workflow`, `effect/cluster` and `effect/sql` are on the lint's unstable-API list. The
  spike allows them only in `spike/durable/tsconfig.json`. Product use would need that allowance in the root
  `tsconfig.json`.

### Why it does not fit

- A resumed workflow replays its body from the top and skips finished activities (read). An activity that was
  cut off runs again (observed). So "send the prompt" is at-least-once, and the safety still comes from Letta.
- The thing it waits for cannot arrive. After a restart someone has to ask Letta what happened and complete
  the deferred by hand. That reconciliation is the whole job, and it is the same code the journal needs.
- One editor can start several lacp processes. With one shared database they take each other's work. The
  SQLite runner lock is taken when the address is the same or the lock expired (read), and every lacp would
  use the default address `localhost:34431`. Giving each process its own address was not tried. A database
  per session would avoid it and would multiply the files.

## Candidate B: a journal field on the session record

In `spike/durable/src/Journal.ts` and `test/journal.test.ts`. No dependency.

One optional field, `openTurn: { messageId, accepted, workers }`, on the JSON record `SessionIds` already
writes with a temp file and rename. Unknown fields are kept, so an older lacp reading a newer record loses
nothing (tested).

- `intend` before sending, `accept` when Letta accepts, `owe` and `settle` for worker reports, clear at the end
  of the turn.
- On open, `reconcile` asks the remote about `messageId` and returns one of: nothing open, never sent,
  still running, finished (with the reports that were owed), interrupted (same). It never sends anything.

### Observed (6 tests, all pass)

Killed before send; killed after send but before the record said so; finished while lacp was down; interrupted
with reports owed; a settled turn; unknown record fields kept. All against the fake remote, not a real Letta.

### Cost

- **Lines:** 133 for the journal, 134 of tests. In the product it would be a field in `SessionIds` plus calls
  at the points where `Turn` changes phase. I did not write that part, since `src/` is out of bounds here.
- **Dependencies, bundle, migrations:** none. The field is optional, so old records are valid.
- **Debugging:** open the JSON file.
- **Writes:** two to four small file writes per turn. Not measured against real turn latency.

### What it can and cannot do

- Can: on resume, tell the client that the last turn was cut off, and that N worker reports will not arrive.
  Can keep replay from closing the open tool call as `completed`.
- Cannot: stop Letta from re-running an interrupted prompt, bring back a worker report, or tell whether an
  editor tool's side effect happened.
- Needs: a way to say "outcome unknown" to the client. Which ACP shape carries that was not explored.

Fixing bug 2 below gives part of the same benefit with no record at all, because Letta's rows already show
that the tool call has no result.

## Upstream state at Effect 4.2.1

All read, from the vendored changelog and source and from `gh` on Effect-TS/effect, except where a test above
is cited.

- The three issues named in #2 are closed and their fixes are in 4.0.6, so in 4.2.1: #9357 (fix #9394),
  #9442 (fix #9443), #9335 (fix #9336). Also #9239, #9237, #9234. Two of them were re-checked by test above.
- `effect/workflow` and `effect/cluster` are still marked `@stability unstable`: new features may land in
  patch releases and breaking changes in minor ones.
- That has happened. 4.1.0 changed `SqlMessageStorage` and `SingleRunner` to need `Digest` instead of `Crypto`.
  Patches 4.1.3 and 4.1.6 added required methods to custom `MessageStorage` and a new migration.
- Changelog entries touching workflow or cluster per release: 4.0.6: 20, 4.0.7: 5, 4.1.0: 3, 4.1.1: 4,
  4.1.2: 6, 4.1.3: 5, 4.1.5: 5, 4.1.6: 10, 4.1.7: 1, 4.2.0: 3, 4.2.1: 1. It is slowing down, and it is not still.
- Open now: #11817 (no API to purge, list or inspect executions; rows are never deleted), #11879, #11888,
  #10058 (a runner that lost its lock can still write), #10965.
- Upstream's own `ClusterWorkflowEngine` tests use memory storage. I found no upstream test that runs cluster
  workflows on `sqlite-node`.
- A message marked read is not delivered again for ten minutes unless reset; a starting runner resets the
  shards it acquires. Shard locks expire after 35 s.

## pi-durable

Read, not run. `pi-durable` (1.10.0) is a whole durable agent harness: it owns conversations, model turns and
tools, which is the part Letta owns here. Its README calls it experimental and says the API changes without
notice. Custom work goes through `defineTask`, phases with checkpoints whose steps must be safe to repeat,
which is the same at-least-once rule as an Effect activity. It is written with promises and its own context
object, not Effect, and brings eight dependencies. The example file linked from issue #2 (`12-tasks.ts`) no
longer exists under that name. It offers nothing for lacp that the two candidates above do not, and it would
bring a second runtime style into a codebase that forbids one.

## Process lifetime

The editor starts lacp over stdio and lacp dies with it. lacp starts the Letta App Server, which dies with
lacp (observed, within 1.5 s). So after any restart, three things are true:

- Nothing is running. There is no turn to rejoin, only stored rows to read.
- Whatever lived in the App Server's memory is gone: a pending approval, and in practice a worker's report.
- The first `runtime_start` may make Letta re-run the last prompt (observed for a kill during a model call).

Durable local state can therefore only improve what lacp _says_ after a restart. It cannot improve what
_happened_. To change what happened, the App Server would have to outlive lacp. `LACP_APP_SERVER_URL` already
lets lacp connect to a server it did not start, and with the server alive Letta finished the turn and stored
the answer after the connection closed (observed, directly against Letta, not through lacp). A pending
approval was still lost in that case. Running a long-lived server is a product decision with its own
questions (who starts it, who stops it, which port) and is outside this spike.

## Bugs found in `src`

Not fixed here, as instructed. Both are replay bugs and both are visible without any durability work.

1. **A re-run prompt is replayed twice.** Fixed in #40: a replay sends one user message per `otid`, and Letta's
   live echo of the re-run is not sent after a replay that sent the prompt. As found: kill lacp during a slow
   model call, start it again, and `session/resume` with `replayFrom: { type: "start" }`. The prompt's text
   appears twice in the replay under one `messageId`, and a third time live as Letta re-runs. Cause: Letta
   stores a second user row with the same `otid` when it re-runs, and replay emits both.
2. **A tool call with no stored result is replayed as `completed`.** Kill lacp while a permission request is
   pending, or while an editor MCP tool is running, then resume. Replay ends with the tool call `pending` and
   then `completed`. `Translator.finishTurn` closes open tool calls at the end of replay
   (`src/letta/Translator.ts`, around lines 737 to 752). The test "killed while an approval is pending" in
   `spike/durable/test/baseline.test.ts` asserts the current statuses `["pending", "completed"]` so the
   behaviour is on record. When the bug is fixed that assertion should change.
   **Fixed in #39:** such a call is now replayed as `cancelled` (`failed` on ACP v1) with a line that says its
   outcome is unknown, and the assertion is `["pending", "cancelled"]`. The tables above describe the state before.

A related design gap, not a bug: after such a kill a keyed retry is answered as already inserted while the
turn is dead, so the client is never told.

## Assumptions

- The cloud backend behaves like the local backend for dedup, re-run and approvals. Not checked: the rules for
  this spike forbade a cloud account.
- The scripted model stands for a real model. Timing and streaming differ.
- `SIGKILL` stands for a crash and for the editor being force-quit. Power loss and a full disk were not tried.
- The fake `Remote` matches Letta where it matters. It models dedup and lookup only. It does not model
  Letta's own re-run, which is why neither prototype claims to handle it.
- Other platforms behave like macOS. In particular, whether the App Server child dies with lacp on Windows
  and Linux was not checked.

## Remaining unknowns

- What happens to a retry after the one-hour dedup entry expires. Presumably it runs again.
- Why one finished answer was missing after a kill, and whether Letta flushes lazily.
- Why Letta re-runs after a kill during a model call and not after a kill during an approval through lacp.
- Where a worker report lives before delivery, and whether Letta could be asked for it later.
- Whether distinct runner addresses per process make a shared SQLite file safe.
- Which ACP v1 and v2 shape should carry "this turn was cut off, outcome unknown".
- One child process was still alive 1.5 s after the kill in the MCP and worker runs. Not identified.

## How to reproduce

```sh
npm run spike:durable                                         # 12 prototype tests, 2 baseline tests skipped
LACP_E2E_LETTA="$(command -v letta)" npm run spike:durable   # also the 2 baseline tests against a real letta
```

The spike is not part of `npm test`. It has its own `tsconfig.json` and `vitest.config.ts` and needed no change
to the root lint, Effect gate or `tsconfig.json`. The direct WebSocket probes of Letta and the other kill
cases were one-off plain Node scripts in a scratch directory. They are not committed, because plain Node side
effects do not pass this repository's Effect gate and rewriting them all was not worth a new exception. Their
results are the "observed" lines above that the two baseline tests do not cover.
