/**
 * Where the host's Letta Code keeps its Letta Cloud login.
 *
 * Letta Code stores the OAuth refresh token and API key in the system keychain
 * when it runs under Bun (`Bun.secrets`, service `letta-code`), and in
 * `~/.letta/settings.json` when it runs under Node. Under Bun it also moves a
 * login it finds in that file into the keychain, after which Letta Code under
 * Node can no longer see it. So the runtime has to follow the login.
 */
import { Effect, FileSystem, Option, Path, Predicate, Schema, String as Str } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import type { AuthMode } from "../Config.ts"

const KEYCHAIN_SERVICE = "letta-code"
const KEYCHAIN_ACCOUNTS = ["letta-refresh-token", "letta-api-key"]

const Settings = Schema.Struct({
  refreshToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  env: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)))
})
const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(Settings))

const isNonEmptyString = (value: unknown): value is string =>
  Predicate.isString(value) && Str.isNonEmpty(Str.trim(value))

/** Whether `LETTA_API_KEY` is set (to something) in `env`. */
export const hasEnvironmentKey = (env: Readonly<Record<string, string | undefined>>): boolean =>
  isNonEmptyString(env["LETTA_API_KEY"])

/**
 * Which credential Letta Code ends up with when `LETTA_API_KEY` is set:
 * Letta Code prefers it to the stored login, unless lacp removes it.
 */
export const environmentKeyNote = (
  auth: AuthMode,
  env: Readonly<Record<string, string | undefined>>
): Option.Option<string> => {
  if (!hasEnvironmentKey(env)) return Option.none()
  if (auth === "host") {
    return Option.some(
      "LETTA_API_KEY is set in this environment, and Letta Code uses it ahead of your Letta login " +
        "(set LACP_AUTH=cloud-oauth to use the login instead)"
    )
  }
  if (auth === "cloud-oauth") {
    return Option.some(
      "LETTA_API_KEY is set, but LACP_AUTH=cloud-oauth keeps it from Letta Code, so your Letta login is used"
    )
  }
  return Option.none()
}

/** Letta Code's global settings file for a HOME. */
const settingsPath = (path: Path.Path, home: string) => path.join(home, ".letta", "settings.json")

/** What `~/.letta/settings.json` says about signing in. Never the credential itself. */
export interface StoredSettings {
  /** Whether the file holds a login (an OAuth refresh token or an API key). */
  readonly login: boolean
  /** The Letta server the file names (`env.LETTA_BASE_URL`), when it names one. */
  readonly baseUrl: Option.Option<string>
}

/** Reads {@link StoredSettings} for a HOME. A missing or unreadable file holds nothing. */
export const storedSettings = Effect.fnUntraced(function*(home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(settingsPath(path, home)).pipe(Effect.option)
  const settings = Option.flatMap(text, decodeSettings)
  const stored: StoredSettings = {
    login: Option.exists(
      settings,
      (s) => isNonEmptyString(s.refreshToken) || isNonEmptyString(s.env?.["LETTA_API_KEY"])
    ),
    baseUrl: Option.flatMap(
      settings,
      (s) => Option.filter(Option.fromNullishOr(s.env?.["LETTA_BASE_URL"]), isNonEmptyString)
    )
  }
  return stored
})

/** Whether `~/.letta/settings.json` holds a login (an OAuth refresh token or an API key). */
export const inSettingsFile = (home: string) => Effect.map(storedSettings(home), (stored) => stored.login)

/** Letta Cloud, the server Letta Code talks to unless `LETTA_BASE_URL` names another. */
const LETTA_CLOUD_API_URL = "https://api.letta.com"

/**
 * Whether `baseUrl` names a Letta server other than Letta Cloud. Letta Code
 * asks for a credential before it calls Letta Cloud, and for no other server.
 */
export const isSelfHosted = (baseUrl: Option.Option<string>): boolean =>
  Option.exists(baseUrl, (url) => url !== LETTA_CLOUD_API_URL)

/**
 * Whether Letta Code under Bun uses the system keychain on this host. It does
 * not when `LETTA_SKIP_KEYCHAIN_CHECK=1`, or on Linux without a D-Bus session.
 */
export const keychainInUse = (platform: string, env: Readonly<Record<string, string | undefined>>): boolean =>
  env["LETTA_SKIP_KEYCHAIN_CHECK"] !== "1" &&
  !(platform === "linux" && !isNonEmptyString(Str.trim(env["DBUS_SESSION_BUS_ADDRESS"] ?? "")))

/**
 * Whether the macOS keychain holds Letta Code's login. `None` on other
 * platforms and whenever a probe cannot establish presence or absence.
 */
export const inKeychain = Effect.fnUntraced(function*(platform: string) {
  if (platform !== "darwin") return Option.none<boolean>()
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  let uncertain = false
  for (const account of KEYCHAIN_ACCOUNTS) {
    // Without -g or -w, `security` only looks the item up; it never reads the secret.
    const code = yield* spawner.exitCode(
      ChildProcess.make("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], {
        forceKillAfter: "250 millis",
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore"
      })
    ).pipe(Effect.option, Effect.timeoutOption("1 second"), Effect.map(Option.flatten))
    if (Option.exists(code, (value) => value === 0)) return Option.some(true)
    // macOS security exits with the low byte of errSecItemNotFound (-25300).
    if (!Option.exists(code, (value) => value === 44)) uncertain = true
  }
  return uncertain ? Option.none<boolean>() : Option.some(false)
})
