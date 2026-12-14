# Upstream ACP v2 schema

Unmodified copies of the Agent Client Protocol v2 JSON Schema, for `npm run acp:check`. See
[ACP schema review](../../../docs/development/acp-schema-review.md) for how they are used and how to update them.

|                |                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Source         | <https://github.com/agentclientprotocol/agent-client-protocol>, directory `schema/v2/`                |
| Commit         | `6cfd016aa671d049c7ae35a0354f09b68168050c` (committed 2026-12-11)                                     |
| Schema version | `2.0.0-beta.7` (`schema/v2/Cargo.toml` at that commit)                                                |
| Fetched        | 2026-12-13                                                                                            |
| License        | Apache-2.0, Copyright 2025 Zed Industries, Inc. and contributors. The text is in [`LICENSE`](LICENSE) |

## Files

| File                   | What it is                                                      |
| ---------------------- | --------------------------------------------------------------- |
| `schema.json`          | The stable (Preview) schema                                     |
| `schema.unstable.json` | The stable schema plus the unstable extensions                  |
| `meta.json`            | The method names of `schema.json`, by side                      |
| `meta.unstable.json`   | The method names of `schema.unstable.json`, by side             |
| `LICENSE`              | Upstream's license, from the repository root at the same commit |

Do not edit or reformat these files. `dprint.json` excludes `schemas/acp/v2/*.json` so `npm run format` leaves them
byte-for-byte as upstream publishes them. Nothing in `src/` reads them; they are not part of the published package.
