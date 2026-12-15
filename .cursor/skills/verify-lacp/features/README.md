# lacp verification map

This directory is the maintained source for verifying user-facing lacp behavior. Read this index before driving, then use the matching feature file as the recipe.

## Baseline preconditions

- Work from the lacp repo root with `npm install` completed.
- Prefer `npm run build` so `dist/main.js` matches the tree under test when doctor or stdio serve is involved.
- Put evidence in `.cursor/skills/verify-lacp/evidence/<run-id>/` (or `VERIFY_EVIDENCE_DIR`).
- Put disposable real-Letta homes/projects in `/tmp/lacp-verify-<run-id>/` (or `VERIFY_SCRATCH_DIR`).
- Run `npm run verify:lacp -- doctor` (or `node dist/main.js doctor`) and record the outcome. Missing Letta is a documented skip for real-Letta tiers, not a FakeLetta failure.
- Never drive a `lacp` process this verification run did not start.
- Default harness is FakeLetta + AcpClient. Name the harness in every artifact.

## Driving conventions

- Start every recipe from the baseline unless its preconditions say otherwise.
- Prefer ACP method names and FakeLetta command types over fragile timing sleeps.
- Treat every command as literal. Keep Vitest `-t` strings unchanged.
- Run FakeLetta drives through `npm run verify:lacp -- drive --feature <id>` or the Vitest line in the feature file.
- Run real-Letta e2e only with `LACP_E2E_LETTA` set to a working `letta`.
- Run T3 smoke only with `npm run smoke:t3` when Chrome and Letta local backend are available.
- Restore scratch after a mutation. Do not remove proof artifacts during cleanup.

## Proof and skip reporting

- Capture the client action and the resulting ACP/Letta state, not only the final assertion message.
- FakeLetta proof includes Vitest output and which filter ran.
- Doctor proof includes stdout, stderr, and exit code.
- Real-Letta / T3 proof includes the harness log directory and must say those tiers ran.
- Record the feature ID and entry point with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped real-Letta entry point as verified through FakeLetta alone.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-lacp` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Doctor](./doctor.md) covers CLI health checks against the host Letta install.
- [Open a session](./open-session.md) covers lazy conversations: open without Letta work, then create on first prompt.
- [Permission prompts](./permissions.md) covers tool approval requests forwarded to the ACP client.
- [Delete a session](./session-delete.md) covers ACP v2 hide-on-delete without deleting Letta conversations.
- [Fork a session](./session-fork.md) covers ACP v2 fork onto a copied conversation.
