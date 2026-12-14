# Evidence for 0002

The source readings behind [the ACP v2 Preview assessment](../0002-acp-v2-preview-assessment.md), one file per
subject, each written on 2026-12-13 with file and line for its claims and a list of what it could not determine.

- `upstream.md`: ACP v2 at `6cfd016` against lacp.
- `t3.md`: T3 Code at `81734545`.
- `zed.md`: Zed at `3c13985`, ACP SDK 5.8.0.
- `v1-clients.md`: Zed's default path, CodeCompanion.nvim, agent-shell, marimo, and the v1 schema.

`auth-status.md` is later (2026-12-14, for #22) and differs: it marks each claim as run against Letta Code 0.34.98
or read in its source.

`child-sessions.md` is later too (2026-12-14, for #17): Letta's background workers against ACP child sessions, each
claim marked run or read, with a design sketch and a recommendation.

The four above are readings, not test results: each says nothing was run. The one run is the T3 Code smoke test recorded
in the assessment. They are a snapshot and are not kept up to date.
