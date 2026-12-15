/**
 * A session's additional workspace roots (ACP `additionalDirectories`).
 *
 * Letta Code has no extra roots for a session: `runtime_start` takes one
 * `cwd`, and its only list of further directories is
 * `permissions.additionalDirectories` in the settings files of the user and
 * the project, shared by every session there. Its tools are not confined to
 * the working directory either, so there is nothing for lacp to grant. What a
 * root set changes is what the agent and the client's MCP servers know:
 *
 * - the agent is told the roots in a `<system-reminder>` text part put before
 *   the user's next prompt, which is how Letta Code itself tells the agent its
 *   working directory, and again whenever the list it was told has changed;
 * - the client's MCP servers get them from `roots/list`, after the working
 *   directory.
 *
 * No tool call is approved because of a root: Letta asks for exactly what it
 * asked for before (see "Additional directories" in `docs/architecture.md`).
 */
import { Array as Arr, Effect, type FileSystem, Option, type Path, pipe, Result, String as Str } from "effect"

/** Characters that would let a path add lines to the reminder. */
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u

/** How many roots a reminder lists; the rest are counted. */
export const LISTED_MAX = 32

/** Why a client's `additionalDirectories` cannot be used. */
export interface InvalidRoot {
  readonly path: string
  readonly reason: string
}

const withoutTrailingSeparator = (path: Path.Path, directory: string) => {
  const normalized = path.normalize(directory)
  return normalized.length > path.parse(normalized).root.length && Str.endsWith(normalized, path.sep)
    ? Str.slice(0, -path.sep.length)(normalized)
    : normalized
}

/**
 * The roots a client sent, as a session keeps them: each absolute, normalized
 * by its text alone (`..`, doubled and trailing separators), and listed once,
 * in the client's order. Nothing is read from disk here, so a root may not
 * exist and symlinks are not followed. Omitted, `null` and `[]` are no roots.
 */
export const fromWire = (
  path: Path.Path,
  directories: ReadonlyArray<string> | null | undefined
): Result.Result<ReadonlyArray<string>, InvalidRoot> => {
  const roots: Array<string> = []
  for (const directory of directories ?? []) {
    if (!path.isAbsolute(directory)) {
      return Result.fail({ path: directory, reason: "each additional directory must be an absolute path" })
    }
    if (LINE_BREAKING.test(directory)) {
      return Result.fail({ path: directory, reason: "an additional directory must not contain control characters" })
    }
    roots.push(withoutTrailingSeparator(path, directory))
  }
  return Result.succeed(Arr.dedupe(roots))
}

/** Whether `child` is `root` or below it, by the text of the two paths. */
const within = (path: Path.Path, child: string, root: string) => {
  const relative = path.relative(root, child)
  return relative === "" ||
    (relative !== ".." && !Str.startsWith(relative, `..${path.sep}`) && !path.isAbsolute(relative))
}

/** A root the agent is told about. */
export interface ListedRoot {
  readonly path: string
  readonly exists: boolean
}

/** What the agent is told of a session's roots. */
export interface Listing {
  /** The roots that add something to the working directory, each under the first spelling the client gave. */
  readonly roots: ReadonlyArray<ListedRoot>
  /** Roots left out because their path cannot be written into the reminder. */
  readonly unlisted: number
}

/**
 * The roots worth telling the agent about, read against the disk as it is
 * now: without the working directory and what lies inside it, and with two
 * roots that are one directory (a symlink and its target, the two spellings
 * T3 Code sends of each folder) listed once. A root that does not exist is
 * kept and marked: the client named it, and it may be created later.
 */
export const listing = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  roots: ReadonlyArray<string>
) {
  const real = (directory: string) => fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory))
  const realCwd = yield* real(cwd)
  const seen = new Set<string>()
  const listed: Array<ListedRoot> = []
  let unlisted = 0
  // Keep the original spelling and order while probing independent roots concurrently.
  const resolvedRoots = yield* Effect.forEach(
    roots,
    (root) => Effect.map(real(root), (resolved) => ({ root, resolved })),
    { concurrency: 6 }
  )
  for (const { root, resolved } of resolvedRoots) {
    if (within(path, root, cwd) || within(path, resolved, realCwd) || seen.has(resolved)) continue
    seen.add(resolved)
    // A path that could close the reminder is not written into it.
    if (Str.includes("<")(root) || Str.includes(">")(root)) {
      unlisted++
      continue
    }
    listed.push({ path: root, exists: yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false)) })
  }
  return { roots: listed, unlisted } satisfies Listing
})

/** The paths of a listing: what a conversation is recorded as having been told. */
export const told = (list: Listing): ReadonlyArray<string> => Arr.map(list.roots, (root) => root.path)

const OPEN = "<system-reminder>"
const CLOSE = "</system-reminder>"
const INTRO =
  "This is an automated message from the application the user works in, sent through lacp. The user did not type it."

/**
 * The reminder that tells the agent the session's roots, or that it has none
 * any more. It says what the list does not do: it approves nothing.
 */
export const reminder = (cwd: string, list: Listing): string => {
  if (list.roots.length === 0 && list.unlisted === 0) {
    return Arr.join([
      OPEN,
      INTRO,
      `The workspace of this session is now only the current working directory (${cwd}). ` +
      "Directories named earlier as additional workspace directories are no longer part of it.",
      CLOSE
    ], "\n")
  }
  const shown = Arr.take(list.roots, LISTED_MAX)
  const more = list.roots.length - shown.length + list.unlisted
  return pipe(
    [
      OPEN,
      INTRO,
      `Besides the current working directory (${cwd}), the workspace of this session has these directories:`,
      ...Arr.map(shown, (root) => `- ${root.path}${root.exists ? "" : " (does not exist at the moment)"}`),
      ...(more > 0 ? [`- Not listed: ${more} more`] : []),
      "Treat them as part of the project the user is working on. Relative paths still resolve against the current " +
      "working directory, so name files in these directories by absolute path. This list replaces any earlier list " +
      "of additional workspace directories. It grants no permission: every tool call is approved as it was before.",
      CLOSE
    ],
    Arr.join("\n")
  )
}

/**
 * The reminder a prompt must carry, if any: the listing differs from what the
 * conversation was last told. A conversation told nothing has been told of no
 * roots.
 */
export const notice = (
  cwd: string,
  list: Listing,
  last: Option.Option<ReadonlyArray<string>>
): Option.Option<string> => {
  const now = told(list)
  const before = Option.getOrElse(last, (): ReadonlyArray<string> => [])
  const same = now.length === before.length && Arr.every(now, (root, index) => root === before[index])
  return same && (list.unlisted === 0 || Option.isSome(last)) ? Option.none() : Option.some(reminder(cwd, list))
}
