# Open a session

Opening a session gives the ACP client a lacp session id without creating a Letta conversation until the first prompt, so provider probes and unused sessions leave nothing behind in Letta.

## Sub-features

- `session-new` returns a `lacp-…` session id and config options (model, effort, mode).
- `session-lazy` does not send `runtime_start` to Letta before the first prompt.
- `session-first-prompt` creates the conversation on `session/prompt` and forwards the user message as Letta `input`.
- `session-mode` starts the conversation in the mode chosen before the first prompt (or from `LACP_PERMISSION_MODE`).

## How to get to it (user POV)

- In an ACP host (Zed, T3 Code, …), start a new Letta/lacp thread or agent session.
- A host may open a session only to read settings (T3 provider checks); that must not create a Letta conversation.
- Send the first user message in the thread to materialize the conversation.

## Driving it with verify-lacp

Preconditions:

- Dependencies installed.
- FakeLetta harness (default); no real `letta` required.
- `npm run verify:lacp -- doctor` may have failed for missing Letta; that does not block this feature.

- **Drive.** Run `npm run verify:lacp -- drive --feature open-session`.
- **Equivalent Vitest.** Run `npx vitest run test/sessions.test.ts -t "opens a session without creating anything in Letta"`.
- **Observable result.** The test passes when: after `initialize` + `session/new` there is no `runtime_start`; after `session/prompt` a `runtime_start` with `create_conversation` appears and Letta receives an `input` create_message for that conversation.
- **Optional follow-on.** `npx vitest run test/sessions.test.ts -t "starts the conversation in the mode chosen before the first prompt"` proves mode selection before first prompt.
- **Proof.** Keep `<evidence>/open-session.vitest.txt` and `open-session.status.txt`. Summary must say harness `FakeLetta`.

## Gotchas

- Session ids before the first prompt look like `lacp-<uuid>`; after attach they may be listed alongside conversation ids — assert behavior, not a single id shape across all APIs.
- Real editors need an existing Letta agent (`LETTA_AGENT_ID` or last-used); lacp never creates agents. FakeLetta tests inject `agent-test`.
- Do not mark real-Letta e2e verified unless `LACP_E2E_LETTA` ran successfully.
- Closing a never-prompted session must still leave Letta empty of new conversations.
