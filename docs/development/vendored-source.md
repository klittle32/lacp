# Vendored source

For maintainers bumping the `effect` dependency in `package.json` and keeping `.repos/` in sync.

## What `.repos/` holds

`.repos/` holds a read-only `git subtree` copy of Effect in `.repos/effect/`, pinned to the `effect` version in `package.json`. Coding agents read this tree for real source, tests, and examples instead of guessing APIs. See [Effect guidance](../agents/effect-guidance.md) for what agents consult there.

Never edit files inside `.repos/` and never import from `.repos/` in application code.

## Pulling a new release

When you bump `effect` in `package.json`, start from a clean working tree and pull the matching release tag. Effect tags releases as `effect@<version>`:

```sh
git subtree pull --prefix=.repos/effect https://github.com/Effect-TS/effect.git effect@<version> --squash
```
