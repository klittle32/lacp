# ACP schema review

For maintainers checking lacp against a newer ACP v2 schema: how to update the vendored upstream schema, what `npm run acp:check` tells you, and what you still have to read by hand.

lacp's v2 wire schemas are hand-written in `src/acp/V2.ts` and `src/acp/Content.ts`, and cover the part of the protocol lacp implements. Upstream publishes the whole protocol as JSON Schema. The script compares the two. It reports and exits 0: lacp implements a subset on purpose, so a difference is something to judge, not a failure. It is not part of `npm run verify`.

## 1. Update the vendored schema

The upstream files live in [`schemas/acp/v2/`](../../schemas/acp/v2/README.md), unmodified. Pick the upstream commit to review against (a release tag's commit, or the commit an issue names) and fetch the five files at it:

```sh
COMMIT=<full commit sha>
BASE=https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/$COMMIT
for f in schema.json schema.unstable.json meta.json meta.unstable.json; do
  curl -sfL "$BASE/schema/v2/$f" -o "schemas/acp/v2/$f"
done
curl -sfL "$BASE/LICENSE" -o schemas/acp/v2/LICENSE
```

Then update `schemas/acp/v2/README.md`: the commit and its date, the schema version (`version` in `schema/v2/Cargo.toml` at that commit), and the date you fetched. Do not format the JSON; `dprint.json` excludes it.

## 2. Run the comparison

```sh
npm run --silent acp:check > acp-check.txt
```

The output has one report for the stable schema and one for the unstable schema. The unstable report lists only what it adds: a difference already printed for the stable schema is counted and not repeated, and a method the stable schema does not have is marked `[not in the stable schema]`. That split is the first cut between Preview behavior and unstable extensions.

Each report lists, in this order:

| Section                                                   | What a line means                                                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Methods and notifications each side lacks                 | Matched by name and kind (`request` or `notification`). `handled by` is upstream's side for the method                  |
| Session update variants each side lacks                   | The `sessionUpdate` tags of `session/update`                                                                            |
| Fields each side lacks                                    | `Definition.field`, whether the side that has it requires it, and the first place it was reached                        |
| Fields one side requires and the other treats as optional | Both directions                                                                                                         |
| Fields where upstream allows null and V2.ts does not      | A client may send `null` and lacp would reject the message                                                              |
| Other union variants, enum members                        | Tags and literals on one side only                                                                                      |
| Unions and enums one side leaves open                     | Upstream accepts unknown values there (its `other` variant); a closed lacp schema rejects them                          |
| Modelled differently                                      | The two sides describe the value in different ways. The line says whether the fields below it were still compared       |
| Notes                                                     | Exports of `V2.ts` the script could not pair with an upstream definition, and inconsistencies inside the upstream files |

A line names the nearest upstream definition (`NewSessionRequest.systemPrompt`), so one difference in a shared type is printed once, with `(+N more)` for the other places it is reached from.

Read the differences in the direction the data flows. lacp decodes what the client sends (`initialize`, `session/new`, `session/prompt` params, the `session/request_permission` result) and encodes what it sends (`session/update`, results). A closed enum or a missing optional field matters on the decoding side, where an unknown value fails the request. On the encoding side it only means lacp never sends that value.

## 3. Read the upstream changelog

The script compares two snapshots. It does not say what changed or why. Read `schema/v2/CHANGELOG.md` in the upstream repository from the version lacp was last reviewed against (the header comment of `src/acp/V2.ts` and the latest assessment under `docs/decisions/`) to the new one. For each entry note whether it is a breaking change, a new optional capability, or an unstable extension. Entries that rename or remove something show up in the script's output on both sides: once as "upstream has", once as "V2.ts has".

## 4. Check by hand what the script cannot see

The script ends with its own list of what it does not compare. The parts that need a person:

- **Ordering.** Which update must come before which, for example a prompt's `user_message` echo before the `state_update` that ends the turn, or replayed history before `replay_complete`. Read the protocol documentation for each update lacp sends and compare with `src/acp/ProjectV2.ts` and the tests in `test/projection.test.ts` and `test/replay.test.ts`.
- **MUST and SHOULD behavior.** Requirements in upstream's prose and in the `description` of a schema definition: id consistency between a prompt's response and its echoed message, what cancellation must do to pending tool calls and permission requests, when a capability must be advertised before a method may be used.
- **Capabilities and negotiation.** A method lacp lacks is only a gap if a client may call it without a capability lacp advertises. Check each upstream-only method against the capability that gates it, and check that v1 negotiation still works.
- **Client behavior.** What T3 Code and Zed do with a field: whether they send it, require it, or ignore it. The schema says what is valid; only the client's source and a smoke run (`npm run smoke:t3`) say what happens.
- **Direction.** The script matches methods by name. It does not check that lacp handles the methods upstream assigns to the agent and calls the ones assigned to the client. `src/agent/AcpServer.ts` has the handler sets.
- **Constraints.** Integer against number, minimum and maximum, formats, string patterns, and JSON Schema `if`/`then` rules are not compared.
- **Fields lacp decodes as unknown.** `mcpServers` entries are decoded one by one (`src/acp/Mcp.ts`), so the script sees `unknown` in the request. The exported `McpServer` schema is compared separately, by name.
- **Semantics of a field that exists on both sides.** The same name with a changed meaning produces no line.

## 5. Record the assessment

Write the result as a dated decision record in [`docs/decisions/`](../decisions/), next to `0001-acp-version.md`: the upstream commit and schema version, what is required, what is optional, what is unstable, what lacp will change and what it will not. Link the issues that carry the work. Keep the script's output out of the repository; the vendored files and the commit in their README are enough to reproduce it.

When a later change brings `src/acp/V2.ts` to the reviewed version, update the version in that file's header comment in the same change.
