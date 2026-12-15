/**
 * Detectors for agent mistake classes that kept shipping green tests
 * (see AGENTS.md "Agent mistake gates" and the codex-merge interrogate).
 */
import { Array as Arr, String as Str } from "effect"

export interface MistakeProblem {
  readonly line: number
  readonly message: string
}

/** Exception marker: same line or the previous line, with `--` reason and `expires YYYY-MM-DD`. */
export const INVENTED_EXCEPTION_MARKER = "lacp-allow-invented-letta-message"

/**
 * Phrases Codex invented for classifier tests. Letta Code does not emit them;
 * real strings live in `test/helpers/LettaMessages.ts`.
 */
export const INVENTED_LETTA_MESSAGE_PATTERNS: ReadonlyArray<{
  readonly id: string
  readonly pattern: RegExp
  readonly useInstead: string
}> = [
  {
    id: "unknown-model-quoted",
    pattern: /Unknown model\s+'/i,
    useInstead: "LettaMessages.modelNotFound"
  },
  {
    id: "unsupported-model-bare",
    pattern: /["'`]unsupported model[.!]?["'`]/i,
    useInstead: "LettaMessages.modelNotFound"
  },
  {
    id: "invalid-effort-bare",
    pattern: /["'`]invalid effort[.!]?["'`]/i,
    useInstead: "LettaMessages.invalidReasoningEffort(...)"
  }
]

/** Past-mistake snippets for proof tests (built so this file is not self-flagged). */
export const PAST_INVENTED_SNIPPETS = {
  unknownModel: Arr.join(["Unknown", " model ", "'x'"], ""),
  unsupportedModel: Arr.join(["\"", "unsupported", " model", "\""], ""),
  invalidEffort: Arr.join(["\"", "invalid", " effort", "\""], "")
} as const

const EXCEPTION_LINE = new RegExp(
  `${INVENTED_EXCEPTION_MARKER}\\s+--\\s+.+;\\s*expires\\s+(\\d{4}-\\d{2}-\\d{2})`,
  "i"
)

type ExceptionLookup =
  | { readonly _tag: "None" }
  | { readonly _tag: "Allowed" }
  | { readonly _tag: "Invalid"; readonly message: string }

const lookUpException = (text: string, today: string): ExceptionLookup => {
  if (!Str.includes(text, INVENTED_EXCEPTION_MARKER)) return { _tag: "None" }
  const match = EXCEPTION_LINE.exec(text)
  if (match === null) {
    return {
      _tag: "Invalid",
      message: `${INVENTED_EXCEPTION_MARKER} needs \`-- <reason>; expires YYYY-MM-DD\``
    }
  }
  const expires = match[1]!
  if (expires < today) {
    return {
      _tag: "Invalid",
      message: `${INVENTED_EXCEPTION_MARKER} expired on ${expires}; use LettaMessages instead`
    }
  }
  return { _tag: "Allowed" }
}

/** Same line or up to two lines above (covers a comment above a multi-line assert). */
const exceptionOnOrAbove = (lines: ReadonlyArray<string>, line: number, today: string): ExceptionLookup => {
  for (let back = 0; back <= 2; back++) {
    const index = line - 1 - back
    if (index < 0 || index >= lines.length) continue
    const found = lookUpException(lines[index]!, today)
    if (found._tag !== "None") return found
  }
  return { _tag: "None" }
}

/**
 * Invented Letta failure strings in test sources (findings 1–2).
 * `today` is YYYY-MM-DD (UTC) so expiry is deterministic in unit tests.
 */
export const inventedLettaMessageProblems = (source: string, today: string): Array<MistakeProblem> => {
  const lines = Str.split(source, "\n")
  const problems: Array<MistakeProblem> = []
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1
    const text = lines[i]!
    for (const banned of INVENTED_LETTA_MESSAGE_PATTERNS) {
      if (!banned.pattern.test(text)) continue
      const exception = exceptionOnOrAbove(lines, line, today)
      switch (exception._tag) {
        case "Allowed":
          break
        case "Invalid":
          problems.push({ line, message: exception.message })
          break
        case "None":
          problems.push({
            line,
            message: `invented Letta failure string (${banned.id}); use ${banned.useInstead} ` +
              `from test/helpers/LettaMessages.ts (or ${INVENTED_EXCEPTION_MARKER} -- reason; expires YYYY-MM-DD)`
          })
          break
        default: {
          const _exhaustive: never = exception
          return _exhaustive
        }
      }
    }
  }
  return problems
}

/** Source-shape pins that finding 9 mutants deleted while the suite stayed green. */
export interface SourcePin {
  readonly id: string
  readonly file: string
  readonly pattern: RegExp
  readonly message: string
}

export const SOURCE_PINS: ReadonlyArray<SourcePin> = [
  {
    id: "finishing-await-before-prompt",
    file: "src/agent/Agent.ts",
    pattern: /while\s*\(\s*Option\.isSome\(\s*session\.finishing\s*\)\s*\)/,
    message: "prompt ownership must await session.finishing before taking the turn"
  },
  {
    id: "finishing-cancel-entry",
    file: "src/agent/Agent.ts",
    pattern: /if\s*\(\s*Option\.isSome\(\s*session\.finishing\s*\)\s*\)\s*return/,
    message: "Agent.cancel must return while session.finishing is set"
  },
  {
    id: "finishing-cancel-recheck",
    file: "src/agent/Agent.ts",
    pattern: /session\.turn\s*!==\s*current\s*\|\|\s*Option\.isSome\(\s*session\.finishing\s*\)/,
    message: "Agent.cancel must re-check session.finishing after withdrawQuestions"
  },
  {
    id: "finishing-set-foreground",
    file: "src/agent/Frames.ts",
    pattern: /Option\.isSome\(\s*session\.finishing\s*\)\s*\|\|\s*session\.foreground\s*===\s*state/,
    message: "setForeground must no-op while session.finishing is set"
  },
  {
    id: "question-claim-once",
    file: "src/agent/Frames.ts",
    pattern: /answeredQuestions\.has\(\s*receipt\.toolCallId\s*\)/,
    message: "question answers must claim receipt.toolCallId once via answeredQuestions"
  },
  {
    id: "question-claim-clear",
    file: "src/agent/Frames.ts",
    pattern: /answeredQuestions\.clear\s*\(\s*\)/,
    message: "cleanUpTurn must clear answeredQuestions each turn"
  }
]

export const sourcePinProblems = (relative: string, source: string): Array<MistakeProblem> => {
  const problems: Array<MistakeProblem> = []
  for (const pin of SOURCE_PINS) {
    if (pin.file !== relative) continue
    if (!pin.pattern.test(source)) {
      problems.push({
        line: 1,
        message: `missing pin ${pin.id}: ${pin.message}`
      })
    }
  }
  return problems
}

/**
 * Sibling test sprawl: a new `test/foo-bar.test.ts` when `test/foo.test.ts` already
 * exists (operator: agents add one-way tests instead of extending existing suites).
 */
const testBasename = (file: string) => {
  const withoutDir = Str.startsWith(file, "test/") ? Str.slice(file, 5) : file
  return Str.endsWith(withoutDir, ".test.ts") ? Str.slice(withoutDir, 0, -8) : withoutDir
}

export const siblingTestSprawlProblems = (
  existingTestFiles: ReadonlyArray<string>,
  addedTestFiles: ReadonlyArray<string>
): Array<string> => {
  const existingBasenames = new Set(Arr.map(existingTestFiles, testBasename))
  const problems: Array<string> = []
  for (const added of addedTestFiles) {
    const base = testBasename(added)
    if (Str.includes(base, "/")) continue
    for (const existing of existingBasenames) {
      if (existing === base) continue
      if (Str.startsWith(base, `${existing}-`) || Str.startsWith(existing, `${base}-`)) {
        problems.push(
          `${added}: extend test/${existing}.test.ts instead of adding a sibling suite ` +
            `(agents must modify pre-existing tests, not only add one-way files)`
        )
      }
    }
  }
  return problems
}

/**
 * When `src/` changes and new test files appear with no edits to any pre-existing
 * test file, fail. Pass allowlisted new-module paths explicitly.
 */
export const additiveOnlyTestProblems = (input: {
  readonly srcChanged: boolean
  readonly addedTestFiles: ReadonlyArray<string>
  readonly modifiedExistingTestFiles: ReadonlyArray<string>
  readonly allowlistedAdds: ReadonlyArray<string>
}): Array<string> => {
  if (!input.srcChanged) return []
  const added = Arr.filter(input.addedTestFiles, (file) => !Arr.contains(input.allowlistedAdds, file))
  if (added.length === 0) return []
  if (input.modifiedExistingTestFiles.length > 0) return []
  return Arr.map(
    added,
    (file) =>
      `${file}: src/ changed but no pre-existing test file was modified; ` +
      `extend an existing suite (do not only add one-way tests)`
  )
}

/** Parse `git diff --name-status` lines into added/modified paths. */
export const parseNameStatus = (output: string): {
  readonly added: Array<string>
  readonly modified: Array<string>
  readonly deleted: Array<string>
} => {
  const added: Array<string> = []
  const modified: Array<string> = []
  const deleted: Array<string> = []
  for (const raw of Str.split(output, "\n")) {
    if (raw.length === 0) continue
    const status = raw[0]
    const path = pipeTrimPath(raw)
    if (path.length === 0) continue
    if (status === "A") added.push(path)
    else if (status === "M" || status === "R" || status === "C" || status === "T") modified.push(path)
    else if (status === "D") deleted.push(path)
  }
  return { added, modified, deleted }
}

const pipeTrimPath = (line: string): string => {
  // `git diff --name-status`: "M\tpath" or "R100\told\tnew"
  const parts = Str.split(line, "\t")
  if (parts.length >= 3 && (line[0] === "R" || line[0] === "C")) return Str.trim(parts[2]!)
  if (parts.length >= 2) return Str.trim(parts[1]!)
  return Str.trim(Str.slice(line, 1))
}

/** New test files that may be added without touching an older suite (first coverage of an area). */
export const ADDITIVE_TEST_ALLOWLIST: ReadonlyArray<string> = [
  // Proof suite for these gates themselves.
  "test/agent-mistakes.test.ts"
]

/** Whether a relative path is under the test tree and a vitest file. */
export const isTestFile = (relative: string) => Str.startsWith(relative, "test/") && Str.endsWith(relative, ".test.ts")

export const isSrcFile = (relative: string) => Str.startsWith(relative, "src/")
