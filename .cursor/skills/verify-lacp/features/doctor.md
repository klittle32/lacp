# Doctor

Doctor reports which Letta Code install lacp will use and whether its App Server starts, so a user (or editor setup) can confirm lacp is wired before opening a session.

## Sub-features

- `doctor-version` prints the lacp version on stdout.
- `doctor-letta` resolves `letta` (PATH, `LACP_LETTA_PATH`, or install discovery) and prints path, version, and runtime.
- `doctor-app-server` starts or connects to the App Server and prints `app server: OK` with Letta Code metadata.
- `doctor-missing-letta` fails clearly when Letta Code is not installed.

## How to get to it (user POV)

- Run `lacp doctor` after install or from source (`npm run build && node dist/main.js doctor`).
- Run `npm run dev -- doctor` while developing from `src/`.
- Configure editors only after doctor reports a healthy App Server (or knowingly use FakeLetta-only verification).

## Driving it with verify-lacp

Preconditions:

- Repo root with dependencies installed.
- Prefer a built `dist/main.js` (`npm run build`).
- Evidence directory created for this run.

- **Version line.** Run `npm run verify:lacp -- doctor` (or `node dist/main.js doctor`). Stdout begins with `lacp ` followed by the package version.
- **Healthy install.** When `letta` is available, exit code is `0` and stdout contains `app server: OK`.
- **Missing install.** When `letta` is unavailable, exit code is non-zero and stderr names `LettaNotFound` (or the doctor error). Record this as an unverified real-Letta path; continue with FakeLetta features.
- **Proof.** Keep `doctor.stdout.txt`, `doctor.stderr.txt`, and `doctor.exit.txt` under the evidence run directory.

## Gotchas

- Editors launched from a GUI may not see the shell `PATH`; doctor in a terminal can pass while the editor still cannot find `letta` or `lacp`.
- `LACP_AUTH=api-key` requires `LETTA_API_KEY`; misconfiguration fails before App Server checks.
- A successful doctor does not create an ACP session; open-session still needs a drive.
- Do not treat FakeLetta Vitest green as doctor success.
