# Authentication status (#22): what Letta Code has, and what lacp can read

Written on 2026-12-14 against Letta Code 0.34.98 (`letta.js` of the installed package) and ACP v2 at the vendored
schema. Each claim is marked **run** (done against real Letta Code on a throwaway home) or **read** (from the
source). No Letta account, login or real API key was used. Every credential was made up, and a made-up one was
only ever sent to an HTTP server on the same machine.

## The schema

Read from `schemas/acp/v2/schema.json` (the unstable file has the same definitions):

- Capability `capabilities.auth.status: {}`: the agent serves `auth/status` and may send `auth/status_update`.
  It says nothing about `auth/login` and `auth/logout`, which a non-empty `authMethods` advertises.
- `auth/status` has no parameters. The agent must not change any state for it and must not answer `-32000`.
- The response and the notification are the same snapshot: `state` and optional `accounts`.
- `state`: `authenticated` ("Credentials are configured. This does not guarantee that they are valid."),
  `unauthenticated` (missing, expired or known invalid), `not_required`, `unknown`.
- `accounts[]`: `label` (required), `description`, `active`, `name`, `email`, `organization`. Display only, and
  no field may hold a secret.
- `auth/status_update` is a whole snapshot for the connection. It may be sent at any time after `initialize`,
  and should be sent only when it differs from the last one sent.

## 1. The authentication states of Letta Code

| State                        | Where it is kept                                                                                                                                                                                                            | Mark |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Local backend, no account    | Nothing to keep. Chosen by `--backend local`, else `preferredBackendMode` in `~/.letta/settings.json`, else `LETTA_LOCAL_BACKEND_EXPERIMENTAL`                                                                              | run  |
| Cloud OAuth login            | Under Bun: system keychain, service `letta-code`, accounts `letta-refresh-token` and `letta-api-key`. Under Node: `~/.letta/settings.json`, fields `refreshToken`, `tokenExpiresAt`, `env.LETTA_API_KEY` (the access token) | read |
| API key from the environment | `LETTA_API_KEY` of the process. It is used ahead of a stored login                                                                                                                                                          | run  |
| Self-hosted server           | `LETTA_BASE_URL` of the process, else `env.LETTA_BASE_URL` in the settings file. Letta Code asks for a credential only when the server is Letta Cloud                                                                       | run  |

Which one is in effect:

- **Backend: the App Server says.** `app_server_info_response.backend` is `local` or `api` (**run**: `--backend
  local`, `--backend cloud`, no flag on an empty home gives `api`, no flag with `preferredBackendMode: "local"`
  saved gives `local`). lacp already reads this frame at connect.
- **Credential: no frame, command or subcommand says.** The App Server protocol has no whoami and
  `app_server_info` carries no account (**read**: `buildAppServerInfoResponse`). The device status has no auth
  field. So the only read-only sources are the environment lacp passes on and whether the settings file or the
  keychain holds a login. lacp reads presence only: `security find-generic-password` without `-g` or `-w`, and
  whether the file's fields are non-empty.
- `LETTA_SKIP_KEYCHAIN_CHECK=1` turns the keychain off in Letta Code, and so does Linux without
  `DBUS_SESSION_BUS_ADDRESS` (**read**: `isKeychainAvailable`).
- The `letta` launcher of an npm install runs `bun` when it is on PATH and `node` otherwise (**read**: the first
  line of `dist/letta.js`). lacp cannot tell which, so for a launcher it counts the keychain too.

## 2. Telling a bad credential from a network failure

Three different answers, all from real Letta Code, to the same `session/new` (**run**):

| Situation                                               | Letta's error                                                              | lacp answers |
| ------------------------------------------------------- | -------------------------------------------------------------------------- | ------------ |
| Letta Cloud, no credential at all                       | `Missing LETTA_API_KEY. Run 'letta' to configure authentication, or set …` | `-32000`     |
| A server that answers 401 (a made-up key, local server) | `401 {"detail":"…"}`                                                       | `-32000`     |
| A server that cannot be reached                         | `Connection error.`                                                        | `-32603`     |
| A server that answers 503                               | `503 {"detail":"…"}`                                                       | `-32603`     |

- The first is decided inside Letta Code before any request is sent (**read**: `getClient`; **run**: the local
  server saw no request).
- The App Server starts and answers `app_server_info` in all four. Only a command that needs the Letta client
  fails. `session/list` with no agent to list for asks Letta nothing and returns an empty list.
- No call checks a credential without using it. A failed OAuth refresh reads
  `Failed to refresh access token from <host>: <oauth error>` when the auth server refused, and names the network
  when it could not be reached (**read**: `refreshAccessToken`, `toOAuthActionError`). Neither was run: it needs
  a login. Whether lacp's `isAuthFailure` matches the refusal depends on the auth server's wording, which was
  not seen, so a refused refresh may be `-32603` and leave the status as it was.
- **A turn with a credential that expires while it runs was not observed.** With a refused credential no session
  starts, so no turn exists to look at.
- **A running App Server keeps the login it started with** (**run**, under Node): a credential written to the
  settings file after it started changed nothing, and the same request failed the same way until the App Server
  was started again. Under Bun an App Server that holds no credential reads the keychain again on each use
  (**read**: `getClient`), which was not run.

## 3. lacp before this change

- `host`: no `--backend` flag, the environment passed on. `cloud-oauth`: `--backend cloud` and an empty
  `LETTA_API_KEY`. `api-key`: `--backend cloud` and the key. `local`: `--backend local` (**read**:
  `src/letta/AppServer.ts`).
- The terminal method `letta-setup` is offered for `host` and `cloud-oauth` to a client with terminal auth.
- `authenticate` and `auth/login` answered `{}` for that method and did nothing else.
- `auth/logout` answered `{}` and logged a line. Nothing was signed out, so the answer read as a sign-out that
  did not happen. "Informational" was not accurate for a client that shows the result.

## 4. The clients

From `zed.md` and `t3.md` in this directory (source readings; neither client was run for this):

- **Zed** asks `auth/status` once at connect and takes `auth/status_update`, both only when the agent advertises
  `auth.status`. Without the capability it never asks, which was the case until now. It sends `auth/login` only
  for `agent` methods: a terminal method runs the agent's command in a Zed terminal and lacp is not told when it
  ends. It offers logout whenever `authMethods` is non-empty.
- **T3 Code** has no auth status code. It calls `auth/login` after a `-32000` from session setup and retries. Its
  turn client advertises no `auth.terminal`, so lacp offers it no method and it has nothing to log out of.
- What each shows for `unknown`, for an account list, or for a refused logout was not determined.

## 5. What lacp reports, and when it knows of a change

| What lacp finds                                                                   | `state`                                              |
| --------------------------------------------------------------------------------- | ---------------------------------------------------- |
| The backend is `local` (lacp's own flag, or the App Server's answer under `host`) | `not_required`                                       |
| Letta refused a request for want of a valid credential (`-32000`)                 | `unauthenticated`                                    |
| The backend is not known yet (`host`, and no App Server has answered)             | `unknown`                                            |
| `LETTA_API_KEY` reaches Letta Code, or a stored login is where it reads it        | `authenticated`                                      |
| Letta Cloud and no credential anywhere lacp can look                              | `unauthenticated`                                    |
| Another server and no credential                                                  | `unknown`, or `not_required` once a session started  |
| An App Server lacp did not start, or a keychain lacp cannot look in               | `unknown`, or `authenticated` once a session started |

`authenticated` means configured, as the schema defines it. lacp does not test the credential.

lacp knows of a change, and sends `auth/status_update`, only:

- when a v2 session request (`session/new`, `resume`, `fork`, `list`) is refused by Letta with `-32000`;
- when one starts a session after that;
- when the next session request after a refusal finds a different credential on the host (the user signed in
  meanwhile), or the client sends `auth/login`: lacp starts the App Server again so the login is read;
- when the App Server, slow or failing at first, answers which backend it runs.

It does not know when a credential expires or is revoked while nothing is asked of Letta, when a turn fails for
it, or when the user signs out with Letta Code. Those show at the next session request.

## Not verified

- Anything with a real Letta Cloud login: the stored-login states on a real host, an expired or revoked refresh
  token, the keychain under Bun, the account's name or organization (lacp reports none).
- Zed and T3 Code were not run against this.
- A turn that fails for a credential.

## How leakage was checked

`test/auth-status.test.ts` and the `authentication status` tests in `test/e2e.test.ts` collect every ACP frame
the client received and every log line at the lowest level (which includes each frame to and from Letta Code and
Letta Code's own output), assert that the collection contains what it should (so that the check is not empty),
and assert that the made-up key and token appear nowhere in it. Changing one log line to print the key makes
the test fail.
