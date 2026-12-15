# Permission prompts

When Letta Code needs approval for a tool, lacp asks the ACP client (`session/request_permission`) and forwards the answer, including allow-once / always-allow style options the client selects.

## Sub-features

- `permission-ask` surfaces a pending tool approval as `session/request_permission`.
- `permission-allow` continues the turn after the client selects an allow option.
- `permission-policy` lets the test client answer automatically (`allowOnce`) or leave the request open (`unanswered`).

## How to get to it (user POV)

- In an editor session with a non-unrestricted permission mode (or when Letta still asks), trigger a tool that needs approval.
- Choose allow / reject in the host's permission UI.
- "Always allow" suggestions from Letta are presented as options when available.

## Driving it with verify-lacp

Preconditions:

- Dependencies installed.
- FakeLetta harness.
- Feature under test does not require a real Letta install.

- **Drive.** Run `npm run verify:lacp -- drive --feature permissions`.
- **Equivalent Vitest.** Run `npx vitest run test/turn-diagnostics.test.ts -t "an approval and a tool call are waits of the turn"`.
- **Observable result.** The agent emits `session/request_permission`; after the client answers, the turn continues and diagnostics record an approval wait (without leaking the tool's raw input into the summary where the test forbids it).
- **Proof.** Keep `<evidence>/permissions.vitest.txt` and `permissions.status.txt`. Harness: `FakeLetta`.

## Gotchas

- Default test policy is `allowOnce`; use `unanswered` when the recipe must observe a hanging permission.
- Permission UI differs by host; wire proof is the JSON-RPC request/response, not a screenshot of Zed/T3 unless running `smoke:t3`.
- Cancelling the turn while a permission is open must withdraw or close the client-facing request (see session-delete / cancel tests) — do not only assert the tool failed.
