# Fork a session

ACP v2 `session/fork` opens a new lacp session on a Letta-copied conversation at the latest point, so the user can branch history without sharing later prompts (while still sharing the same Letta agent memory).

## Sub-features

- `fork-advertise` offers fork only to ACP v2 clients.
- `fork-copy` creates a child session whose conversation is Letta's fork of the source.
- `fork-latest-only` rejects forks from an earlier message (`-32602`) instead of silently forking HEAD.
- `fork-parent` records `parentSessionId` in lacp's session record without telling the client a graph API.

## How to get to it (user POV)

- In T3 Code, use "Fork from this response" (or the host's equivalent) on a finished turn.
- Prompt in the fork; the source thread's later messages must not appear there.
- Attempting to fork from an earlier message should be refused by a well-behaved client or by lacp.

## Driving it with verify-lacp

Preconditions:

- Dependencies installed.
- FakeLetta harness.
- ACP v2 client initialize.

- **Drive.** Run `npm run verify:lacp -- drive --feature session-fork`.
- **Equivalent Vitest.** Run `npx vitest run test/session-fork.test.ts -t "session/fork is advertised to v2 clients only"`.
- **Broader coverage.** `npx vitest run test/session-fork.test.ts` when changing fork semantics.
- **Observable result.** v2 advertises fork; a successful fork yields a new session id; FakeLetta records a `conversation_fork` from the source conversation.
- **Proof.** Keep `<evidence>/session-fork.vitest.txt` and `session-fork.status.txt`. Harness: `FakeLetta`.

## Gotchas

- Fork shares agent memory with the parent; only message history is copied.
- Compacted conversations fork from the last summary onward.
- Work in progress is not copied cleanly; do not require a mid-turn fork to look identical to the source.
- Real Letta Cloud fork behavior may differ from local FakeLetta; say so if only FakeLetta ran.
- `smoke:t3` covers T3's own fork UI when that tier is available.
