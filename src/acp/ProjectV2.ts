/**
 * Projects version-neutral session events onto ACP v2 wire shapes.
 *
 * The domain model is already v2-shaped, so this is mostly a renaming: tool
 * calls are `tool_call_update` upserts, terminals are agent-owned displays,
 * diffs carry structured changes plus a `git_patch`, and the foreground state
 * machine is reported with `state_update`.
 */
import { Array as Arr, Option, pipe, Predicate, Record as Rec, Schema, String as Str } from "effect"
import { Base64 } from "effect/encoding"
import * as ClientProfile from "../domain/ClientProfile.ts"
import {
  type Command,
  type ConfigOption,
  type DiffHunk,
  type PermissionRequest,
  type Question,
  type QuestionAnswer,
  type QuestionOutcome,
  type QuestionRequest,
  type SelectChoice,
  SessionEvent,
  type ToolCallPatch,
  ToolContent
} from "../domain/Events.ts"
import type * as V2 from "./V2.ts"

type Updates = ReadonlyArray<V2.SessionUpdate>

const configOption = (option: ConfigOption, choices: ReadonlyArray<SelectChoice>): V2.SessionConfigOption => ({
  type: "select",
  configId: option.id,
  name: option.name,
  description: option.description,
  category: option.category,
  currentValue: option.currentValue,
  options: Arr.map(choices, (o) => ({ value: o.value, name: o.name, description: o.description }))
})

/**
 * The config options that apply to the session (those with choices). A
 * client that shows one session's options for all models gets every model's
 * choices where an option has them.
 */
export const configOptions = (
  options: ReadonlyArray<ConfigOption>,
  everyModel: boolean
): Array<V2.SessionConfigOption> =>
  Arr.flatMap(options, (option) => {
    const choices = everyModel ? option.everyModelOptions ?? option.options : option.options
    return choices.length > 0 ? [configOption(option, choices)] : []
  })

const lines = (text: string): Array<string> => text === "" ? [] : pipe(text, Str.replace(/\n$/, ""), Str.split("\n"))

/**
 * A `git_patch` for one file: absolute paths, no `a/`/`b/` prefixes. Without
 * Letta-provided hunks, the old and new snippets become a single hunk.
 */
export const gitPatch = (path: string, oldText: string | null, newText: string, hunks?: ReadonlyArray<DiffHunk>) => {
  const header = [`diff --git ${path} ${path}`, `--- ${oldText === null ? "/dev/null" : path}`, `+++ ${path}`]
  const body = hunks !== undefined && hunks.length > 0
    ? Arr.flatMap(hunks, (h) => [
      `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`,
      ...Arr.map(h.lines, (l) => `${l.type === "add" ? "+" : l.type === "remove" ? "-" : " "}${l.content}`)
    ])
    : (() => {
      const before = oldText === null ? [] : lines(oldText)
      const after = lines(newText)
      return [
        `@@ -${before.length === 0 ? 0 : 1},${before.length} +${after.length === 0 ? 0 : 1},${after.length} @@`,
        ...Arr.map(before, (l) => `-${l}`),
        ...Arr.map(after, (l) => `+${l}`)
      ]
    })()
  return Arr.join([...header, ...body], "\n") + "\n"
}

const content = ToolContent.match({
  Content: (item): V2.ToolCallContent => ({ type: "content", content: item.content }),
  Diff: (item): V2.ToolCallContent => ({
    type: "diff",
    changes: [{ operation: item.oldText === null ? "add" : "modify", path: item.path, fileType: "text" }],
    patch: { format: "git_patch", text: gitPatch(item.path, item.oldText, item.newText, item.hunks) }
  }),
  Terminal: (item): V2.ToolCallContent => ({ type: "terminal", terminalId: item.terminalId })
})

/** Command entries, in session setup responses and `available_commands_update`. */
export const commands = (commands: ReadonlyArray<Command>): Array<typeof V2.AvailableCommand.Type> =>
  Arr.map(commands, (c) => ({
    type: "command",
    name: c.name,
    description: c.description,
    input: c.hint === undefined ? undefined : { type: "text", hint: c.hint }
  }))

export const toolCall = (patch: ToolCallPatch): V2.ToolCallUpdate => ({
  toolCallId: patch.toolCallId,
  name: patch.name,
  title: patch.title,
  kind: patch.kind,
  status: patch.status,
  content: patch.content === undefined ? undefined : Arr.map(patch.content, content),
  locations: patch.locations,
  rawInput: patch.rawInput,
  rawOutput: patch.rawOutput
})

type Notice = Extract<SessionEvent, { readonly _tag: "Notice" }>
type ReplayGap = NonNullable<Extract<SessionEvent, { readonly _tag: "ReplayComplete" }>["gap"]>

const notice = (e: Notice): V2.SessionUpdate => ({
  sessionUpdate: "notice",
  severity: e.severity,
  title: e.title,
  description: e.description
})

/** The upsert that empties a replayed message, by what it is. */
const RESET = { user: "user_message", agent: "agent_message", thought: "agent_thought" } as const

/**
 * A replay's known gap as a notice. ACP v2 says `replay_complete` does not
 * claim that all history was kept, and that a known gap should be reported
 * after it.
 */
const gapNotice = (gap: ReplayGap): Notice => ({
  _tag: "Notice",
  severity: gap.severity,
  title: gap.title,
  description: gap.description
})

export const project = SessionEvent.match({
  UserMessage: (e): Updates => [{ sessionUpdate: "user_message", messageId: e.messageId, content: e.content }],
  UserMessageChunk: (
    e
  ): Updates => [{ sessionUpdate: "user_message_chunk", messageId: e.messageId, content: e.content }],
  AgentMessageChunk: (
    e
  ): Updates => [{ sessionUpdate: "agent_message_chunk", messageId: e.messageId, content: e.content }],
  AgentThoughtChunk: (
    e
  ): Updates => [{ sessionUpdate: "agent_thought_chunk", messageId: e.messageId, content: e.content }],
  // The entity's own upsert with its chunked field emptied, as ACP v2 asks before a replay's chunks.
  MessageReset: (e): Updates => [{ sessionUpdate: RESET[e.kind], messageId: e.messageId, content: [] }],
  ReplayComplete: (e): Updates => [
    { sessionUpdate: "replay_complete" },
    ...(e.gap === undefined ? [] : [notice(gapNotice(e.gap))])
  ],
  // v2 says it with the replayed compaction and, after the marker, the gap's notice.
  ReplayBeginsSummarized: (): Updates => [],
  // v2 says it after the marker, with the gap's notice.
  ReplayLeavesOut: (): Updates => [],
  ToolCall: (e): Updates => [{ sessionUpdate: "tool_call_update", ...toolCall(e.patch) }],
  State: (e): Updates =>
    e.state === "idle"
      ? [{ sessionUpdate: "state_update", state: "idle", stopReason: e.stopReason, error: e.error }]
      : [{ sessionUpdate: "state_update", state: e.state }],
  Terminal: (e): Updates => [{
    sessionUpdate: "terminal_update",
    terminalId: e.terminalId,
    command: e.command,
    cwd: e.cwd,
    output: e.output === undefined ? undefined : { data: Base64.encode(e.output) },
    exitStatus: e.exitCode === undefined ? undefined : { exitCode: e.exitCode }
  }],
  Plan: (
    e
  ): Updates => [{ sessionUpdate: "plan_update", plan: { type: "items", planId: e.planId, entries: e.entries } }],
  AvailableCommands: (e): Updates => [{
    sessionUpdate: "available_commands_update",
    availableCommands: commands(e.commands)
  }],
  ConfigOptions: (
    e
  ): Updates => [{ sessionUpdate: "config_option_update", configOptions: configOptions(e.options, false) }],
  SessionInfo: (e): Updates => [{ sessionUpdate: "session_info_update", title: e.title, updatedAt: e.updatedAt }],
  Usage: (e): Updates => [{ sessionUpdate: "usage_update", used: e.used, size: e.size }],
  // The status goes out every time, never as an omitted patch field: T3 Code's decoder requires it.
  Compaction: (e): Updates => [{
    sessionUpdate: "compaction_update",
    compactionId: e.compactionId,
    status: e.status,
    summary: e.summary,
    error: e.error
  }],
  Notice: (e): Updates => [notice(e)]
})

export interface ProjectorV2 {
  readonly project: (event: SessionEvent) => Updates
}

export interface ProjectorFeatures {
  /** What to send back for a live prompt. Replay always carries the stored content. */
  readonly promptEcho: "full" | "id" | "none"
  /** The client presents `notice` updates; otherwise each notice becomes a finished tool call. */
  readonly notices: boolean
  /** Keeps the ids of those tool calls unique beyond this connection: clients keep tool calls per thread. */
  readonly noticeIdPrefix: string
  /** The client shows one session's config options for all models (see `configOptions`). */
  readonly everyModelOptions: boolean
}

/**
 * What the projector does for the client `initialize` resolved. The echo
 * setting and the notice id prefix belong to this connection, not the client.
 */
export const features = (
  profile: ClientProfile.ClientProfile,
  connection: { readonly echoPrompts: boolean; readonly noticeIdPrefix: string }
): ProjectorFeatures => ({
  promptEcho: connection.echoPrompts ? "full" : profile.quirks.requiresPromptUpdate ? "id" : "none",
  notices: ClientProfile.presentsNotices(profile),
  noticeIdPrefix: connection.noticeIdPrefix,
  everyModelOptions: profile.quirks.everyModelOptions
})

/** A notice as a finished tool call, which every client shows. */
const noticeToolCall = (toolCallId: string, notice: Notice): Updates => [{
  sessionUpdate: "tool_call_update",
  toolCallId,
  title: notice.title,
  kind: "other",
  status: notice.severity === "error" ? "failed" : "completed",
  content: notice.description === undefined
    ? undefined
    : [{ type: "content", content: { type: "text", text: notice.description } }]
}]

/** Projects events for one connection. */
export const makeProjector = (features: ProjectorFeatures): ProjectorV2 => {
  let notices = 0
  const asToolCall = (event: Notice) => {
    notices += 1
    return noticeToolCall(`${features.noticeIdPrefix}-${notices}`, event)
  }
  return {
    project: (event) => {
      if (event._tag === "UserMessage") {
        if (features.promptEcho === "none") return []
        // Omitting content leaves the client's copy intact. An empty array would clear it.
        if (features.promptEcho === "id") return [{ sessionUpdate: "user_message", messageId: event.messageId }]
      }
      if (event._tag === "ConfigOptions") {
        return [{
          sessionUpdate: "config_option_update",
          configOptions: configOptions(event.options, features.everyModelOptions)
        }]
      }
      if (event._tag === "Notice" && !features.notices) return asToolCall(event)
      // The marker itself goes to every client; only the gap's notice follows the client's quirk.
      if (event._tag === "ReplayComplete" && event.gap !== undefined && !features.notices) {
        return [{ sessionUpdate: "replay_complete" }, ...asToolCall(gapNotice(event.gap))]
      }
      return project(event)
    }
  }
}

/** `session/request_permission` params for v2. */
export const permissionParams = (sessionId: string, request: PermissionRequest) => ({
  sessionId,
  title: request.title,
  subject: { type: "tool_call" as const, toolCall: toolCall(request.toolCall) },
  options: Arr.map(request.options, (o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }))
})

// ---------------------------------------------------------------------------
// Questions as an elicitation form
// ---------------------------------------------------------------------------

/** The form field of the request's question at `index`: its choices. */
export const questionField = (index: number) => `q${index + 1}`

/**
 * The field for an answer in the user's own words. T3 Code folds an optional
 * text field named `<id>_other` into the optional single choice `<id>`: one
 * question whose answer may be typed.
 */
export const otherField = (index: number) => `${questionField(index)}_other`

const enumOptions = (question: Question) =>
  Arr.map(question.choices, (choice) => ({
    const: choice.value,
    title: choice.label,
    description: choice.description
  }))

/**
 * A question's two fields: its choices, and free text for another answer.
 * The header is the field's title and the question its description. Neither
 * field is required: the user answers with a choice, with text, or (several
 * choices) with both, and what counts as an answer is the agent's to decide.
 */
const questionProperties = (question: Question, index: number): ReadonlyArray<[string, V2.ElicitationProperty]> => [
  [
    questionField(index),
    question.multiSelect
      ? {
        type: "array",
        title: question.header,
        description: question.question,
        items: { anyOf: enumOptions(question) },
        maxItems: question.choices.length
      }
      : { type: "string", title: question.header, description: question.question, oneOf: enumOptions(question) }
  ],
  [
    otherField(index),
    {
      type: "string",
      title: `${question.header} (other)`,
      description: question.multiSelect
        ? `Anything else to add for: ${question.question}`
        : `Another answer to: ${question.question}`
    }
  ]
]

/**
 * `elicitation/create` params for the agent's questions: one form, scoped to
 * the session and the tool call that asked (never to a request, so `requestId`
 * is absent).
 */
export const elicitationParams = (sessionId: string, request: QuestionRequest): V2.CreateElicitationRequest => ({
  sessionId,
  toolCallId: request.toolCallId,
  mode: "form",
  message: request.questions.length === 1
    ? request.questions[0]?.question ?? ""
    : `The agent has ${request.questions.length} questions for you.`,
  requestedSchema: {
    type: "object",
    properties: Rec.fromEntries(Arr.flatMap(request.questions, questionProperties))
  }
})

const decodeText = Schema.decodeUnknownOption(Schema.NullishOr(Schema.String))
const decodeTexts = Schema.decodeUnknownOption(Schema.NullishOr(Schema.Array(Schema.String)))

/** The answer to one question in a form's content, or none when a value is not what its field allows. */
const questionAnswer = (
  question: Question,
  index: number,
  content: { readonly [key: string]: unknown }
): Option.Option<QuestionAnswer> => {
  const allowed = (value: string) => Arr.some(question.choices, (choice) => choice.value === value)
  const other = Option.map(decodeText(content[otherField(index)]), (text) => text ?? undefined)
  const chosen = content[questionField(index)]
  const selected = question.multiSelect
    ? Option.map(decodeTexts(chosen), (values) => Arr.dedupe(values ?? []))
    : Option.map(decodeText(chosen), (value) => (Predicate.isNullish(value) ? [] : [value]))
  return Option.all({ selected: Option.filter(selected, (values) => Arr.every(values, allowed)), other })
}

/**
 * What a client's `elicitation/create` response says about the questions.
 *
 * `accept` answers them. Its content is checked against the form: each choice
 * must be one that was offered, text must be text, and keys the form does not
 * have are ignored. Content that fails the check is `malformed`: the outcome
 * is `Cancelled`, with the reason. `decline` and `cancel` map to their
 * outcomes, and an action lacp does not know is handled as `cancel`, as the
 * protocol requires.
 */
export const questionOutcome = (
  request: QuestionRequest,
  response: V2.CreateElicitationResponse
): { readonly outcome: QuestionOutcome; readonly malformed: Option.Option<string> } => {
  const settled = (outcome: QuestionOutcome) => ({ outcome, malformed: Option.none<string>() })
  const malformed = (reason: string) => ({ outcome: { _tag: "Cancelled" as const }, malformed: Option.some(reason) })
  if (response.action === "decline") return settled({ _tag: "Declined" })
  if (response.action !== "accept") return settled({ _tag: "Cancelled" })
  const content = response.content ?? {}
  if (!Predicate.isObject(content)) return malformed("its content is not an object")
  const answers = Arr.map(request.questions, (question, index) => questionAnswer(question, index, content))
  return Option.match(Option.all(answers), {
    onNone: () =>
      malformed(
        `the value of ${
          questionField(Option.getOrElse(Arr.findFirstIndex(answers, Option.isNone), () => 0))
        } or of its text field is not one the form allows`
      ),
    onSome: (given) => settled({ _tag: "Answered", answers: given })
  })
}
