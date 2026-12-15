# Delete a session

ACP v2 `session/delete` makes lacp forget the session for this machine's editors: it disappears from lists and cannot be reopened through lacp, while the Letta conversation and messages remain.

## Sub-features

- `delete-advertise` offers `session.delete` only to ACP v2 clients.
- `delete-hide` removes the session from lacp's session list and stores a deleted marker.
- `delete-preserve-letta` never deletes the Letta conversation.
- `delete-in-flight` stops in-flight turn work and withdraws outstanding client requests when deleting.

## How to get to it (user POV)

- In an ACP v2 host (T3 Code, Zed v2 preview), delete the thread/session.
- Confirm the thread is gone from the host's session list after restart of the agent.
- Confirm in Letta Code that the conversation still exists.

## Driving it with verify-lacp

Preconditions:

- Dependencies installed.
- FakeLetta harness.
- ACP v2 initialize (`initializeHybrid` / T3-shaped client).

- **Drive.** Run `npm run verify:lacp -- drive --feature session-delete`.
- **Equivalent Vitest.** Run `npx vitest run test/session-delete.test.ts -t "session/delete is advertised to v2 clients only"`.
- **Broader coverage.** `npx vitest run test/session-delete.test.ts` exercises hide markers, Letta preservation, and in-flight withdrawal; use when changing delete behavior.
- **Observable result.** v2 advertises delete; v1 does not. After delete, lacp no longer resumes that session id; FakeLetta still holds the conversation unless a test explicitly checks absence of delete commands toward Letta.
- **Proof.** Keep `<evidence>/session-delete.vitest.txt` and `session-delete.status.txt`. Harness: `FakeLetta`.

## Gotchas

- Host copy may say "permanently delete"; lacp deliberately does not delete Letta data.
- Markers live under `~/.letta/lacp/sessions` on a real host; FakeLetta tests use disposable homes.
- ACP v1 has no `session/delete` — a missing method there is correct, not a regression.
- T3 deletes probe sessions on its own; `smoke:t3` covers that host path when available.
