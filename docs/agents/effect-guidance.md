# Effect guidance

This guide is for agents writing or changing Effect code in this repo. Look up APIs in `.repos/` instead of guessing or searching the web.

## Core Effect

Read [`.repos/effect/LLMS.md`](../../.repos/effect/LLMS.md) first and follow it. When you are unsure about an API, read its source, tests, and examples in `.repos/effect/`:

- [`.repos/effect/packages/effect/`](../../.repos/effect/packages/effect/)
- [`.repos/effect/packages/platform/`](../../.repos/effect/packages/platform/) (`@effect/platform-node`)
- [`.repos/effect/packages/vitest/`](../../.repos/effect/packages/vitest/) (`@effect/vitest`)
- [`.repos/effect/ai-docs/`](../../.repos/effect/ai-docs/)

Never edit files inside `.repos/` and never import from `.repos/`. Application code imports the installed packages.
