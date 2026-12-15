# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project

`lacp` is an Agent Client Protocol (ACP) server for Letta Code, written as a pure **Effect v4** TypeScript
program. It drives the host's own `letta` install as an App Server and serves ACP v1 and v2 over stdio. Read
`README.md` for the user-facing picture and `docs/architecture.md` for the module map.

## Write Effect Code

When writing Effect code, inspect @.repos/effect/ for examples of idiomatic usage, tests, module structure, and API design. Treat it as the source of truth for Effect patterns.

## Learning more about Effect

This repository uses the Effect Typescript library. The matching source is vendored at `.repos/effect/`
(the `effect` version in `package.json`). That tree is read-only reference material.
See `docs/development/vendored-source.md` when bumping it.

Before writing any Effect code, read `.repos/effect/LLMS.md`. When an API is unclear, read its source, tests,
and examples under `.repos/effect/` (see `docs/agents/effect-guidance.md`).

Do not edit files under `.repos/` and do not import from `.repos/`. Application code imports the installed
packages (`effect`, `@effect/platform-node`, `@effect/vitest`).

## Effect

Write Effect. Plain TypeScript side effects are lint errors (`npm run lint` fails on them, including warnings).

| Plain TypeScript                                                         | Effect v4                                                                                                                       |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `try` / `catch`                                                          | `Effect.try`, `Effect.tryPromise`, `Effect.catch`, `Effect.catchTag`                                                            |
| `throw`                                                                  | `yield*` a `Schema.TaggedError`, or `Effect.fail`. `Effect.die` is a defect                                                     |
| `async` / `Promise`                                                      | `Effect.gen`, `Effect.fn` / `Effect.fnUntraced`, `Effect.promise`, `Effect.tryPromise`                                          |
| `fetch`                                                                  | `HttpClient` from `effect/http`, provided with `FetchHttpClient.layer`                                                          |
| `console.*`                                                              | `Effect.log`, `Effect.logInfo`, `Effect.logWarning`, `Effect.logError`, `Effect.logDebug`, `Effect.logTrace`, `Effect.logFatal` |
| `process.env`                                                            | `Config.String`, `Config.option`, `Config.all`, `Config.withDefault`                                                            |
| `setTimeout` / `setInterval`                                             | `Effect.sleep`, `Schedule`                                                                                                      |
| `Date.now()` / `new Date()`                                              | `Clock.currentTimeMillis`, `DateTime.now`, `DateTime.nowInCurrentZone`                                                          |
| `Math.random()`                                                          | `Random.next`, `Random.nextInt`, `Random.nextIntBetween`                                                                        |
| `crypto.randomUUID()`                                                    | `SecureRandom` from `effect/crypto` (`uuidV4`)                                                                                  |
| `JSON.parse` / `JSON.stringify`                                          | `Schema.fromJsonString`, `Schema.decodeUnknownEffect`, `Schema.encodeEffect`, `Schema.toCodecJson`                              |
| `Schema.decodeSync`, `Schema.encodeSync`, other sync Schema methods      | `Schema.decodeUnknownEffect`, `Schema.decodeEffect`, `Schema.encodeEffect`                                                      |
| `xs.map` / `filter` / `find` / `findIndex` / `join`                      | `Arr.map`, `Arr.filter`, `Arr.findFirst` (`Option`), `Arr.findFirstIndex` (`Option`), `Arr.join` (strings, explicit separator)  |
| `s.trim` / `split` / `replace` / `includes` / `slice`                    | `Str.trim`, `Str.split` (`NonEmptyArray`, no limit), `Str.replace` (a string, not a callback), `Str.includes`, `Str.slice`      |
| `Object.keys` / `Object.entries` / `Object.fromEntries`                  | `Rec.keys`, `Rec.toEntries`, `Rec.fromEntries`                                                                                  |
| `Promise.all` / `Promise.race`                                           | `Effect.all`, `Effect.race` / `Effect.raceAll`                                                                                  |
| `instanceof SomeSchema`                                                  | `Schema.is`                                                                                                                     |
| `node:fs`, `node:path`, `node:child_process`, `node:crypto`, `node:http` | `FileSystem`, `Path`, `ChildProcess` / `ChildProcessSpawner` (`effect/process`), `effect/crypto`, `HttpClient`                  |

One call is data-first (`Arr.map(xs, f)`, `Str.startsWith(text, prefix)`). Two or more steps use `pipe`.
`Arr.findFirst`, `Arr.findFirstIndex`, and `Str.indexOf` return `Option` (`None` where `find` returned
`undefined` and `indexOf` returned `-1`). `Arr.join` accepts strings and needs the separator.

Oxlint extends `@effect/tsgo`'s `effect-native` preset and treats its warnings as errors. `tsconfig.json`
sets the same diagnostics to `"error"` for `src`, `test`, and `scripts`. `scripts/check-rules.ts` fails
the build when a newer `@effect/tsgo` adds a native rule that `diagnosticSeverity` does not set to `"error"`.

Other v4 names: `Context.Service` (not `Context.Tag` / `Effect.Service`), `Layer.effect` (also for scoped layers),
`Schema.TaggedError<Self, { readonly brand: unique symbol }>()(...)`, `Effect.catch`, `Effect.forkChild`,
`Result`, modules `effect/cli`, `effect/process`, `effect/socket`, `effect/encoding` (no `effect/unstable/*`).

Services are classes with `static readonly layer`; build implementations with `Self.of({...})` and methods with
`Effect.fn("Service.method")`. Provide layers once, at the entry point (`src/Cli.ts`).

Model and decode every IO boundary with `Schema` (ACP messages, App Server frames, settings files). Use
`Predicate` / `Match` / `Option`, not hand-written guards.

**stdout is the ACP channel.** Never write to it except through `Transport`. Use `Effect.log*` (routed to stderr);
never `console.*`.

`src/main.ts` captures the `process.env` object once into `Host`. That is the process boundary. Everywhere else,
read configuration with `Config` or the `Host` service.

`scripts/banned-effect.ts` follows local aliases, bracket access, `import()`, `createRequire`, and `getBuiltinModule`. A direct
`process.env` property in `src/main.ts` is the one allowed capture. `test/fixtures/*.mjs` stays out of the gate
because those files are the fake Letta and MCP processes. A `.ts` file in that directory is checked.

Only the HTTP fixture server needs a Node module exception in `scripts/banned-effect.ts`, oxlint and tsconfig.json:

- `test/helpers/McpHttpServer.ts` may import `node:http` to serve the MCP fixture. `HttpClient` does not serve.

Do not add another allowed module without a reason written next to it in this file.

## Commands

```sh
npm install        # also patches tsc with the Effect Language Service (effect-tsgo patch)
npm run check      # tsc (TypeScript 7) with Effect diagnostics
npm run lint       # oxlint --disable-nested-config (does not load .repos/effect/.oxlintrc.json) + dprint + the Effect gate + check-rules + check-agent-mistakes
npm run lint-fix   # oxlint --disable-nested-config --fix + dprint fmt
npm test           # vitest
npm run verify     # check, lint, test, and build
LACP_E2E_LETTA="$(command -v letta)" npm test   # also run end-to-end tests against a real Letta Code
npm run smoke:t3   # drive this checkout in a real T3 Code nightly (Chrome; see scripts/t3-smoke.ts)
npm run capture:frames -- trace.log frames.json   # sanitized Letta frames from a trace log (docs/development/capturing-frames.md)
npm run acp:check  # how src/acp/V2.ts differs from the upstream ACP v2 schema in schemas/acp/v2/; reports, never fails (docs/development/acp-schema-review.md)
```

A task is not done until `npm run verify` passes.

## Suppressions

Do not add `oxlint-disable`, `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, or
`@effect-diagnostics` comments without a reason on that same comment, and never to silence the Effect-native rules
above. A boundary is a scoped `.oxlintrc.json` override, with the reason recorded in this file.

- Oxlint, ESLint, and `@effect-diagnostics` directives need `--` and a reason (`// oxlint-disable-next-line no-console -- scratch log`).
- `@ts-expect-error`, `@ts-ignore`, and `@ts-nocheck` need a reason after the directive (`// @ts-expect-error the fixture is partial`).

`npm run lint` runs `scripts/check-suppressions.ts`, which fails the build when a comment breaks these rules.

## Conventions

- ACP version-specific code lives only in `src/acp/V1.ts`, `src/acp/V2.ts`, `src/acp/Project*.ts` and the handler
  sets in `src/agent/AcpServer.ts`. The core (`src/agent/Agent.ts`) speaks `src/domain/Events.ts` only.
- Letta App Server protocol knowledge lives in `src/letta/`. Decode leniently: Letta Code ships often.
- Tests use `@effect/vitest` (`it.effect`, `it.live`). Prefer driving behaviour through `test/helpers/FakeLetta.ts`
  and `test/helpers/AcpClient.ts` over mocking internals.

## Agent mistake gates

Assume every contributor is an agent that copies the nearest example. These gates make the recurring mistakes
impossible. Prefer architecture, then types, then a lint whose error names the fix, then a test; docs last.
`npm run lint` runs `scripts/check-agent-mistakes.ts`. Proofs live in `test/agent-mistakes.test.ts`.

| Mistake                                                        | Level                      | Enforcement                                                                                                                                                                                                |
| -------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Invented Letta failure strings (interrogate findings 1–2)      | Architecture + lint + test | Real samples in `test/helpers/LettaMessages.ts`; lint bans invented phrases; `it.fails` contracts ratchet the Errors.ts fix. Exception: `lacp-allow-invented-letta-message -- reason; expires YYYY-MM-DD`. |
| One-way additive tests only (operator; findings 5 / 9)         | Lint                       | No sibling `test/foo-bar.test.ts` when `test/foo.test.ts` exists; `src/` changes must also modify a pre-existing test file.                                                                                |
| Unpinned `session.finishing` / `answeredQuestions` (finding 9) | Lint (source pins)         | `SOURCE_PINS` in `scripts/agent-mistakes.ts` require those guards in `Agent.ts` / `Frames.ts`.                                                                                                             |

Drop a row once the mistake cannot happen.
