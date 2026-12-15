/**
 * Translates Letta Code App Server stream deltas (and history rows) into the
 * version-neutral {@link SessionEvent} model.
 *
 * Identity rules follow Letta's own guidance: assistant and reasoning
 * fragments are keyed by message type plus `otid`; tool arguments and results
 * are joined by `tool_call_id`; argument fragments are accumulated until they
 * parse as JSON.
 *
 * One translator lives per ACP session. It is synchronous and keeps only the
 * state needed to produce correct upserts, which keeps it easy to test.
 */
import { Array as Arr, Match, Option, type Path, pipe, Predicate, Schema, String as Str } from "effect"
import type { ContentBlock, ToolKind } from "../acp/Content.ts"
import * as Content from "../acp/Content.ts"
import type {
  DiffHunk,
  PermissionChoice,
  PermissionRequest,
  PlanEntry,
  SessionEvent,
  StopReason,
  ToolCallPatch,
  ToolContent
} from "../domain/Events.ts"
import {
  type ClientToolStart,
  type CommandEnd,
  type CommandStart,
  type ControlRequest,
  Delta,
  DELTA_MESSAGE_TYPES,
  ImagePart,
  ImageSource,
  SummaryDelta,
  TextPart,
  type ToolCallDelta,
  type ToolReturnDelta,
  topLevelKeys,
  type UsageDelta
} from "./Protocol.ts"
import * as Questions from "./Questions.ts"
import * as Tools from "./Tools.ts"

/** Letta stop reasons onto ACP stop reasons; any other is an error. */
export const stopReasonOf = (reason: string): StopReason => {
  switch (reason) {
    case "end_turn":
    case "no_tool_call":
    case "tool_rule":
    case "requires_approval":
      return "end_turn"
    case "cancelled":
      return "cancelled"
    case "max_steps":
      return "max_turn_requests"
    case "max_tokens_exceeded":
    case "context_window_overflow_in_system_prompt":
      return "max_tokens"
    default:
      return "error"
  }
}

export interface TranslatorContext {
  readonly cwd: string
  readonly path: Path.Path
  /** The model's context window, for usage updates. */
  readonly contextWindow: () => Option.Option<number>
  /** Presentation of controller-owned tools (bridged MCP tools), by tool name. */
  readonly externalTool?: (name: string) => Option.Option<{ readonly title: string; readonly kind: ToolKind }>
}

export interface Translator {
  /** Translates one live `stream_delta.delta`. User-message echoes are returned with their `otid`. */
  readonly delta: (delta: unknown) => ReadonlyArray<TranslatedEvent>
  /**
   * Translates one history row from `conversation_messages_list`. A stored
   * summary row is the compaction it records, completed (see
   * {@link replayedCompactionId}). A row that gives nothing may be one lacp
   * does not know: {@link unrecognizedRow} tells.
   *
   * A prompt is translated once. Letta Code runs a prompt again by itself
   * when its server was killed during the turn, and stores it again then: a
   * second user row, with an id of its own and the first row's `otid`. That
   * row gives nothing, so the prompt stays where it was first stored and what
   * both runs left follows it in stored order. Two prompts a user sent have
   * two `otid`s, whatever their text. A user row without an `otid` is always
   * translated.
   */
  readonly history: (message: unknown) => ReadonlyArray<SessionEvent>
  /** Builds the ACP permission request for a Letta `can_use_tool` control request. */
  readonly permission: (request: ControlRequest["request"]) => {
    readonly events: ReadonlyArray<SessionEvent>
    readonly request: PermissionRequest
  }
  /** Closes tool calls left open when a turn ends. */
  readonly finishTurn: (stopReason: "cancelled" | "error" | "end_turn") => ReadonlyArray<SessionEvent>
  /**
   * Ends a replayed history. A tool call the rows hold no result for is closed
   * as `cancelled`, with {@link NO_STORED_RESULT} after what it showed: nothing
   * will finish it, and the rows do not say whether it ran. A call that `live`
   * names is left as the rows had it, because the session's running turn ends it.
   */
  readonly finishReplay: (live: (toolCallId: string) => boolean) => ReadonlyArray<SessionEvent>
  /** Whether the turn that is running has this tool call and no result for it yet. */
  readonly isOpen: (toolCallId: string) => boolean
}

/**
 * What a replayed tool call says when Letta's history holds no result for it: the turn was cut off while it
 * waited for an approval or ran. It does not say the tool did not run, because an editor's tool may have.
 */
export const NO_STORED_RESULT = "Interrupted. Letta's history holds no result for this tool call, so it is not known " +
  "whether it ran."

/** A translated event, a user-message echo the session may want to drop, or a report of finished work. */
export type TranslatedEvent =
  | { readonly _tag: "Event"; readonly event: SessionEvent }
  /** A user message: one chunk for each run of text and each image, in the message's order, and never none. */
  | { readonly _tag: "UserEcho"; readonly otid: Option.Option<string>; readonly events: ReadonlyArray<SessionEvent> }
  /** Letta delivered the `<task-notification>` reports of these background subagents. */
  | { readonly _tag: "SubagentsReported"; readonly subagentIds: ReadonlyArray<string> }
  | {
    readonly _tag: "LoopError"
    readonly message: string
    readonly terminal: boolean
    readonly clientMessageIds: ReadonlyArray<string>
  }
  /** A step of a compaction of the conversation's context (see {@link CompactionStep}). */
  | { readonly _tag: "Compaction"; readonly step: CompactionStep }
  /** The model posted questions to the user (see `Questions.ts`). Live only: a replayed one asks nothing. */
  | { readonly _tag: "Question"; readonly receipt: Questions.Receipt }
  | Unrecognized

/**
 * A delta or history row that was dropped: its `message_type` is one lacp does
 * not know, or (`known`) one it knows whose payload did not decode. Only the
 * type and the top-level key names are reported, never a value.
 */
export interface Unrecognized {
  readonly _tag: "Unrecognized"
  readonly messageType: Option.Option<string>
  readonly known: boolean
  readonly keys: ReadonlyArray<string>
}

/**
 * What Letta said about a compaction. The translator only names the step:
 * whether it is reported, and under which id, is the session's to decide
 * (`Frames.onCompaction`), because a compaction is only reported inside a turn.
 *
 * - `Started`: the `compaction` event. Letta compacts on its own, in a run.
 * - `Summarized`: the `summary_message` that ends an automatic compaction.
 * - `CommandStarted`, `CommandEnded`: the lifecycle of the `/compact` command.
 */
export type CompactionStep =
  | { readonly _tag: "Started" }
  | { readonly _tag: "Summarized"; readonly summary: Option.Option<string> }
  | { readonly _tag: "CommandStarted" }
  | { readonly _tag: "CommandEnded"; readonly success: boolean; readonly output: Option.Option<string> }

/** Letta's command that compacts the conversation on request. */
export const COMPACT_COMMAND = "compact"

/** The message a command's result is sent as: this, then the command's id. */
const COMMAND_RESULT = "command-"

/**
 * The command whose result an event is: the output of a `slash_command_end`
 * or `command_end` delta. A command belongs to no run of Letta's, so the
 * session decides whether its result is shown (`onDelta` in `Frames.ts`).
 */
export const commandOfResult = (event: SessionEvent): Option.Option<string> =>
  event._tag === "AgentMessageChunk" && Str.startsWith(event.messageId, COMMAND_RESULT)
    ? Option.some(Str.slice(event.messageId, COMMAND_RESULT.length))
    : Option.none()

/** Frame one JSON object, leaving validation to the schema. An inner
 * object can itself occupy a whole fragment. Only the outer one is input. */
interface ArgumentStream {
  readonly pieces: Array<string>
  depth: number
  quoted: boolean
  escaped: boolean
}

const append = (stream: ArgumentStream, fragment: string) => {
  stream.pieces.push(fragment)
  for (const char of fragment) {
    if (stream.escaped) stream.escaped = false
    else if (stream.quoted && char === "\\") stream.escaped = true
    else if (char === "\"") stream.quoted = !stream.quoted
    else if (!stream.quoted && char === "{") stream.depth++
    else if (!stream.quoted && char === "}") {
      stream.depth--
      // Schema checks the entire last fragment, including anything after this brace.
      if (stream.depth === 0) return true
    }
  }
  return false
}

interface ToolState {
  name: string
  /** Closed after one object, a malformed stream, an authoritative snapshot or a result. */
  arguments: Option.Option<ArgumentStream>
  input: Option.Option<unknown>
  hunks: ReadonlyMap<string, ReadonlyArray<DiffHunk>>
  started: boolean
  finished: boolean
  terminal: Option.Option<{ readonly command: string; readonly cwd: string }>
  presented: Option.Option<Tools.Presentation>
}

interface Task {
  readonly id: string
  subject: string
  status: PlanEntry["status"]
}

const PERMISSION_ALLOW = "allow"
export const PERMISSION_REJECT = "reject"
export const PERMISSION_ALWAYS_PREFIX = "always:"
const LIVE_OUTPUT_PREFIX = "synthetic-tool-return-stream-"
const MAX_OUTPUT = 20_000
const PLAN_ID = "plan"

const decodeDelta = Schema.decodeUnknownOption(Delta)
const decodeMessageType = Schema.decodeUnknownOption(Schema.Struct({ message_type: Schema.String }))
const decodeSummaryMessage = Schema.decodeUnknownOption(SummaryDelta)
const decodeArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const isTextPart = Schema.is(TextPart)

/** Flattens Letta message content (a string or content parts) to text. */
const contentText = (content: string | ReadonlyArray<unknown>): string =>
  typeof content === "string"
    ? content
    : pipe(content, Arr.filter(isTextPart), Arr.map((part) => part.text), Arr.join(""))

/**
 * Removes what Letta Code injects into user messages: `<system-reminder>`
 * context, and the `<task-notification>` reports of finished background work
 * (with the transcript line that may follow), which the agent's reply covers.
 */
const stripInjected = (text: string) =>
  pipe(
    text,
    Str.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ""),
    Str.replace(
      /<task-notification>[\s\S]*?(?:<\/task-notification>|$)(?:\s*Full transcript available at:[^\n]*\n?)?/g,
      ""
    ),
    Str.trim
  )

const isImagePart = Schema.is(ImagePart)
const decodeImageSource = Schema.decodeUnknownOption(ImageSource)

/**
 * What stands where a stored image was, when the history lacp read holds no data for it: a reference to a
 * file Letta keeps, or a source lacp cannot read.
 */
export const IMAGE_NOT_IN_HISTORY = "[An image was attached here. Letta's history does not hold its data.]"

/** The media types Letta Code stores, by how their base64 data begins: for a source that names none. */
const SIGNATURES = [
  ["iVBORw0KGgo", "image/png"],
  ["/9j/", "image/jpeg"],
  ["R0lGOD", "image/gif"],
  ["UklGR", "image/webp"]
] as const

const sniffed = (data: string): Option.Option<string> =>
  Option.map(Arr.findFirst(SIGNATURES, ([prefix]) => Str.startsWith(data, prefix)), ([, mimeType]) => mimeType)

const image = (data: string, mimeType: string): ContentBlock => ({ type: "image", data, mimeType })

const DATA_URL = "data:"
const BASE64_MARK = ";base64,"

/** The image of a `data:` URL that holds base64. */
const fromDataUrl = (url: string): Option.Option<ContentBlock> =>
  Str.startsWith(url, DATA_URL)
    ? Option.flatMap(Str.indexOf(url, BASE64_MARK), (mark): Option.Option<ContentBlock> => {
      const mimeType = Str.slice(url, DATA_URL.length, mark)
      const data = Str.slice(url, mark + BASE64_MARK.length)
      return mimeType === "" || data === "" ? Option.none() : Option.some(image(data, mimeType))
    })
    : Option.none()

/**
 * A stored image as the block a client is sent, whichever way Letta holds it. An image part always gives a
 * block, so a prompt that was an image alone is never empty:
 *
 * - data in the row (`base64`, or a `letta` source that has it): the image. A source that names no media
 *   type gets the one its data begins as.
 * - a `data:` URL: the image. Any other web URL: a link to it, which is all the row holds.
 * - a reference without data, or a source lacp cannot read: {@link IMAGE_NOT_IN_HISTORY}.
 */
const imageBlock = (source: unknown): ContentBlock =>
  pipe(
    decodeImageSource(source),
    Option.flatMap((stored): Option.Option<ContentBlock> => {
      const data = nonEmpty(stored.data)
      const mimeType = Option.orElse(nonEmpty(stored.media_type), () => Option.flatMap(data, sniffed))
      if (Option.isSome(data) && Option.isSome(mimeType)) return Option.some(image(data.value, mimeType.value))
      return Option.flatMap(
        nonEmpty(stored.url),
        (uri) =>
          Option.orElse(fromDataUrl(uri), (): Option.Option<ContentBlock> =>
            /^https?:\/\//i.test(uri)
              ? Option.some({ type: "resource_link", uri, name: "Image", mimeType: Option.getOrUndefined(mimeType) })
              : Option.none())
      )
    }),
    Option.getOrElse((): ContentBlock => Content.text(IMAGE_NOT_IN_HISTORY))
  )

/**
 * A user message as the blocks a client is shown, in the message's order: each run of text parts as one
 * text block, without what Letta Code and lacp injected ({@link stripInjected}), and each image part as a
 * block of its own ({@link imageBlock}). A run that was only injected text gives nothing, also next to an
 * image. Parts of any other type are not shown.
 */
const userBlocks = (content: string | ReadonlyArray<unknown>): ReadonlyArray<ContentBlock> => {
  const blocks: Array<ContentBlock> = []
  let run = ""
  const endRun = () => {
    const shown = stripInjected(run)
    if (shown !== "") blocks.push(Content.text(shown))
    run = ""
  }
  for (const part of typeof content === "string" ? [{ type: "text", text: content }] : content) {
    if (isTextPart(part)) run += part.text
    else if (isImagePart(part)) {
      endRun()
      blocks.push(imageBlock(part.source))
    }
  }
  endRun()
  return blocks
}

/**
 * The background subagents whose reports a user message carries. Letta Code
 * opens each subagent report's result with `subagent_id=<id>`; reports of
 * background shell commands and monitors carry none.
 */
const reportedSubagents = (text: string): ReadonlyArray<string> =>
  pipe(
    Array.from(Str.matchAll(text, /<task-notification>[\s\S]*?(?:<\/task-notification>|$)/g)),
    Arr.flatMap((report) => Option.toArray(Option.fromNullishOr(/\bsubagent_id=([^\s<]+)/.exec(report[0])?.[1])))
  )

/** A retry of the model request, from the cloud backend's `retry` delta or the local backend's `retry` event. */
const retryNotice = (retry: {
  readonly message?: string | undefined
  readonly attempt?: number | undefined
  readonly max_attempts?: number | undefined
}): SessionEvent => ({
  _tag: "Notice",
  severity: "warning",
  title: retry.attempt === undefined
    ? "Retrying"
    : `Retrying (attempt ${retry.attempt}${retry.max_attempts === undefined ? "" : `/${retry.max_attempts}`})`,
  description: retry.message
})

const nonEmpty = (text: string | null | undefined): Option.Option<string> =>
  Option.filter(Option.fromNullishOr(text), Str.isNonEmpty)

const clip = (text: string) => (text.length > MAX_OUTPUT ? `${Str.slice(text, 0, MAX_OUTPUT)}\n… (truncated)` : text)

/** Reports a delta that did not decode, by its type and key names alone. */
const unrecognized = (delta: unknown): Unrecognized => {
  const messageType = Option.map(decodeMessageType(delta), (d) => d.message_type)
  return {
    _tag: "Unrecognized",
    messageType,
    known: Option.exists(messageType, (type) => DELTA_MESSAGE_TYPES.has(type)),
    keys: topLevelKeys(delta)
  }
}

/**
 * The id of a compaction replayed from history, from the id of its stored
 * summary row. The same row gives the same id in every replay, so a client
 * that is sent the history twice, or resumes again later, upserts one
 * compaction. Row ids are unique within a conversation, as ACP asks of a
 * `compactionId`.
 *
 * It is not the id the compaction had live (`Frames.ts` makes that one up):
 * Letta gives the live deltas and the stored row nothing in common, so a
 * client that saw a compaction live and is then sent the history holds it
 * under two ids.
 */
export const replayedCompactionId = (rowId: string) => `compaction-${rowId}`

/** Whether a history row is the stored summary of a compaction, with the id a replay needs of it. */
export const isSummaryRow = (row: unknown): boolean =>
  Option.exists(decodeSummaryMessage(row), (summary) => Option.isSome(nonEmpty(summary.id)))

/**
 * What to log of a history row that {@link Translator.history} dropped
 * because lacp does not know its `message_type` or could not decode it (a
 * summary row without an id is one). None for a row lacp knows, also when it
 * replays as nothing.
 */
export const unrecognizedRow = (row: unknown): Option.Option<Unrecognized> =>
  Option.isNone(decodeDelta(row)) || (Option.isSome(decodeSummaryMessage(row)) && !isSummaryRow(row))
    ? Option.some(unrecognized(row))
    : Option.none()

export const make = (context: TranslatorContext): Translator => {
  const tools = new Map<string, ToolState>()
  const seen = new Set<string>()
  const tasks: Array<Task> = []
  /** The `otid`s of the user rows `history` translated (see {@link Translator.history}). */
  const prompts = new Set<string>()

  const tool = (id: string, name?: string): ToolState => {
    let state = tools.get(id)
    if (state === undefined) {
      state = {
        name: name ?? "tool",
        arguments: Option.some({ pieces: [], depth: 0, quoted: false, escaped: false }),
        input: Option.none(),
        hunks: new Map(),
        started: false,
        finished: false,
        terminal: Option.none(),
        presented: Option.none()
      }
      tools.set(id, state)
    } else if (name !== undefined && name !== "" && state.name === "tool") {
      state.name = name
    }
    return state
  }

  const toolContext = (): Tools.ToolContext => ({ cwd: context.cwd, path: context.path })

  const presentation = (state: ToolState): Tools.Presentation =>
    Option.match(context.externalTool?.(state.name) ?? Option.none(), {
      onNone: () => Tools.present(state.name, Option.getOrElse(state.input, () => ({})), toolContext(), state.hunks),
      onSome: ({ kind, title }): Tools.Presentation => ({
        title,
        kind,
        locations: [],
        content: [],
        terminal: Option.none()
      })
    })

  /** The full description of a tool call, from what is known so far. */
  const describe = (id: string, state: ToolState): ToolCallPatch => {
    const p = presentation(state)
    state.presented = Option.some(p)
    state.terminal = p.terminal
    const content: Array<ToolContent> = [...p.content]
    if (Option.isSome(p.terminal) && state.started) content.push({ _tag: "Terminal", terminalId: id })
    return {
      toolCallId: id,
      name: state.name,
      title: p.title,
      kind: p.kind,
      locations: p.locations,
      content,
      rawInput: Option.getOrUndefined(state.input)
    }
  }

  const planEvent = (entries: ReadonlyArray<PlanEntry>): SessionEvent => ({ _tag: "Plan", planId: PLAN_ID, entries })

  const tasksPlan = (): SessionEvent =>
    planEvent(Arr.map(tasks, (task) => ({ content: task.subject, status: task.status, priority: "medium" })))

  /** Merges an argument fragment; returns whether the parsed input changed. */
  const mergeArguments = (state: ToolState, fragment: string | null | undefined): boolean => {
    if (Predicate.isNullish(fragment) || fragment === "" || Option.isNone(state.arguments)) return false
    const stream = state.arguments.value
    if (stream.depth === 0) {
      // Only the four JSON whitespace characters may precede the opening brace.
      const first = /[^ \t\n\r]/.exec(fragment)?.[0]
      if (first === undefined) return false
      if (first !== "{") {
        state.arguments = Option.none()
        return false
      }
    }
    if (!append(stream, fragment)) return false
    // Close even on a failed decode. A later suffix is not a new document.
    state.arguments = Option.none()
    const parsed = decodeArguments(Arr.join(stream.pieces, ""))
    if (Option.isNone(parsed)) return false
    state.input = parsed
    return true
  }

  const onToolCall = (delta: typeof ToolCallDelta.Type): Array<SessionEvent> => {
    const fragments = delta.tool_call !== undefined && delta.tool_call !== null
      ? [delta.tool_call]
      : delta.tool_calls !== undefined && delta.tool_calls !== null
      ? Arr.ensure(delta.tool_calls)
      : []
    const events: Array<SessionEvent> = []
    for (const fragment of fragments) {
      const id = fragment.tool_call_id
      if (id === undefined || id === null || id === "") continue
      const isNew = !tools.has(id)
      const state = tool(id, fragment.name ?? undefined)
      const changed = mergeArguments(state, fragment.arguments)
      if (isNew || changed) {
        events.push({
          _tag: "ToolCall",
          patch: { ...describe(id, state), status: state.started ? "in_progress" : "pending" }
        })
      }
      if (changed && Option.isSome(state.input)) {
        const plan = Tools.planFromInput(state.name, state.input.value)
        if (Option.isSome(plan)) events.push(planEvent(plan.value))
      }
    }
    return events
  }

  const onToolStart = (delta: typeof ClientToolStart.Type): Array<SessionEvent> => {
    const state = tool(delta.tool_call_id, delta.tool_name ?? undefined)
    // The snapshot supersedes the stream. If missing or malformed, keep the last known input.
    state.arguments = Option.none()
    const snapshot = Option.flatMap(nonEmpty(delta.tool_args), decodeArguments)
    if (Option.isSome(snapshot)) state.input = snapshot
    state.started = true
    const events: Array<SessionEvent> = [{
      _tag: "ToolCall",
      patch: { ...describe(delta.tool_call_id, state), status: "in_progress" }
    }]
    if (Option.isSome(state.terminal)) {
      events.unshift({
        _tag: "Terminal",
        terminalId: delta.tool_call_id,
        command: state.terminal.value.command,
        cwd: state.terminal.value.cwd
      })
    }
    return events
  }

  const onToolReturn = (delta: typeof ToolReturnDelta.Type): Array<SessionEvent> => {
    const id = delta.tool_call_id
    const state = tool(id)
    const output = delta.tool_return
    const failed = delta.status === "error"
    if (Str.startsWith(delta.id, LIVE_OUTPUT_PREFIX)) {
      // A live snapshot of a running tool's output.
      if (Option.isSome(state.terminal)) return [{ _tag: "Terminal", terminalId: id, output }]
      return [{
        _tag: "ToolCall",
        patch: {
          toolCallId: id,
          status: "in_progress",
          content: [{ _tag: "Content", content: Content.text(clip(output)) }]
        }
      }]
    }
    state.finished = true
    state.arguments = Option.none()
    const events: Array<SessionEvent> = []
    const presented = Option.getOrElse(state.presented, () => presentation(state))
    if (Option.isSome(state.terminal)) {
      events.push({
        _tag: "Terminal",
        terminalId: id,
        output,
        exitCode: Option.getOrElse(Tools.exitCodeOf(output), () => (failed ? 1 : 0))
      })
      events.push({
        _tag: "ToolCall",
        patch: {
          toolCallId: id,
          status: failed ? "failed" : "completed",
          content: state.started
            ? [{ _tag: "Terminal", terminalId: id }]
            : [{ _tag: "Content", content: Content.text(clip(output)) }],
          rawOutput: output
        }
      })
      return events
    }
    const hasDiff = Arr.some(presented.content, (c) => c._tag === "Diff")
    const content: Array<ToolContent> = [...presented.content]
    // Posted questions read as the questions, not as the receipt's JSON.
    const shown = failed
      ? output
      : Option.match(Questions.receiptOf(state.name, output), { onNone: () => output, onSome: Questions.summary })
    if (!hasDiff || failed) content.push({ _tag: "Content", content: Content.text(clip(shown)) })
    events.push({
      _tag: "ToolCall",
      patch: { toolCallId: id, status: failed ? "failed" : "completed", content, rawOutput: output }
    })
    if (!failed) events.push(...planFromResult(state, output))
    return events
  }

  const planFromResult = (state: ToolState, output: string): Array<SessionEvent> => {
    if (state.name === "TaskCreate") {
      const subject = Option.flatMap(state.input, Tools.decodeTaskCreate)
      if (Option.isNone(subject)) return []
      const id = Option.getOrElse(Tools.createdTaskId(output), () => String(tasks.length + 1))
      tasks.push({ id, subject: subject.value.subject, status: "pending" })
      return [tasksPlan()]
    }
    if (state.name === "TaskUpdate") {
      const update = Option.flatMap(state.input, Tools.decodeTaskUpdate)
      if (Option.isNone(update)) return []
      const index = Arr.findFirstIndex(tasks, (task) => task.id === String(update.value.taskId))
      if (Option.isNone(index)) return []
      const task = tasks[index.value]
      if (task === undefined) return []
      if (update.value.status === "deleted") tasks.splice(index.value, 1)
      else {
        if (update.value.status !== undefined) task.status = update.value.status
        if (update.value.subject !== undefined) task.subject = update.value.subject
      }
      return [tasksPlan()]
    }
    return []
  }

  const usage = (delta: typeof UsageDelta.Type): Array<SessionEvent> => {
    const used = delta.context_tokens ?? delta.prompt_tokens
    const size = context.contextWindow()
    if (used === undefined || used === null || Option.isNone(size)) return []
    return [{ _tag: "Usage", used, size: size.value }]
  }

  /** Drops replayed fragments of assistant/reasoning streams. */
  const fresh = (type: string, runId: string | null | undefined, seq: number | null | undefined, id: string) => {
    if (runId === undefined || runId === null || seq === undefined || seq === null) return true
    const key = `${type}:${runId}:${seq}:${id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }

  const event = (e: SessionEvent): TranslatedEvent => ({ _tag: "Event", event: e })
  const events = (es: ReadonlyArray<SessionEvent>) => Arr.map(es, event)

  const translateDelta: (delta: Delta) => ReadonlyArray<TranslatedEvent> = Match.type<Delta>().pipe(
    Match.discriminatorsExhaustive("message_type")({
      assistant_message: (d) => {
        const text = contentText(d.content)
        if (text === "" || !fresh("assistant", d.run_id, d.seq_id, d.otid ?? d.id)) return []
        return [event({ _tag: "AgentMessageChunk", messageId: d.otid ?? d.id, content: Content.text(text) })]
      },
      reasoning_message: (d) => {
        if (d.reasoning === "" || !fresh("reasoning", d.run_id, d.seq_id, d.otid ?? d.id)) return []
        return [event({ _tag: "AgentThoughtChunk", messageId: d.otid ?? d.id, content: Content.text(d.reasoning) })]
      },
      user_message: (d): ReadonlyArray<TranslatedEvent> => {
        const reported = reportedSubagents(contentText(d.content))
        const messageId = d.otid ?? d.id
        const chunks = Arr.map(
          userBlocks(d.content),
          (content): SessionEvent => ({ _tag: "UserMessageChunk", messageId, content })
        )
        return [
          ...(reported.length > 0 ? [{ _tag: "SubagentsReported", subagentIds: reported } as const] : []),
          ...(chunks.length === 0
            ? []
            : [{ _tag: "UserEcho", otid: Option.fromNullishOr(d.otid), events: chunks } as const])
        ]
      },
      tool_call_message: (d) => events(onToolCall(d)),
      approval_request_message: (d) => events(onToolCall(d)),
      client_tool_start: (d) => events(onToolStart(d)),
      client_tool_end: (d) => {
        tool(d.tool_call_id).started = true
        return []
      },
      tool_return_message: (d): ReadonlyArray<TranslatedEvent> => {
        const name = tools.get(d.tool_call_id)?.name ?? ""
        const translated = events(onToolReturn(d))
        if (d.status === "error" || Str.startsWith(d.id, LIVE_OUTPUT_PREFIX)) return translated
        return Option.match(Questions.receiptOf(name, d.tool_return), {
          onNone: () => translated,
          onSome: (receipt) => [...translated, { _tag: "Question", receipt } as const]
        })
      },
      slash_command_start: (d) => commandStart(d),
      slash_command_end: (d) => [...commandEnd(d), ...commandOutput(d)],
      command_end: (d) => commandOutput(d),
      retry: (d) => [event(retryNotice(d))],
      event_message: (d): ReadonlyArray<TranslatedEvent> =>
        d.event_type === "retry"
          ? [event(retryNotice(d.event_data ?? {}))]
          : d.event_type === "compaction"
          ? [{ _tag: "Compaction", step: { _tag: "Started" } }]
          : [],
      summary_message: (d): ReadonlyArray<TranslatedEvent> => [{
        _tag: "Compaction",
        step: { _tag: "Summarized", summary: nonEmpty(d.summary) }
      }],
      loop_error: (d) => [{
        _tag: "LoopError",
        message: d.message,
        terminal: d.is_terminal ?? true,
        clientMessageIds: d.client_message_ids ?? []
      }],
      error_message: (d) => [
        event({
          _tag: "Notice",
          severity: "error",
          title: d.message,
          description: Option.getOrUndefined(nonEmpty(d.detail))
        })
      ],
      usage_statistics: (d) => events(usage(d))
    })
  )

  const commandStart = (d: typeof CommandStart.Type): ReadonlyArray<TranslatedEvent> =>
    d.command_id === COMPACT_COMMAND ? [{ _tag: "Compaction", step: { _tag: "CommandStarted" } }] : []

  const commandEnd = (d: typeof CommandEnd.Type): ReadonlyArray<TranslatedEvent> =>
    d.command_id === COMPACT_COMMAND
      ? [{
        _tag: "Compaction",
        step: { _tag: "CommandEnded", success: d.success !== false, output: nonEmpty(d.output) }
      }]
      : []

  const commandOutput = (d: typeof CommandEnd.Type): ReadonlyArray<TranslatedEvent> =>
    d.output === undefined || d.output === ""
      ? []
      : [event({
        _tag: "AgentMessageChunk",
        messageId: `${COMMAND_RESULT}${d.command_id}`,
        content: Content.text(d.output)
      })]

  const translate = (delta: unknown): ReadonlyArray<TranslatedEvent> =>
    Option.match(decodeDelta(delta), { onNone: () => [unrecognized(delta)], onSome: translateDelta })

  return {
    delta: translate,
    history: (message) =>
      Option.match(decodeSummaryMessage(message), {
        onNone: () =>
          Arr.flatMap(
            translate(message),
            (item) => {
              if (item._tag === "Event") return [item.event]
              if (item._tag !== "UserEcho") return []
              if (Option.isNone(item.otid)) return item.events
              if (prompts.has(item.otid.value)) return []
              prompts.add(item.otid.value)
              return item.events
            }
          ),
        // The compaction the row records. Without an id it has none that would last: see `unrecognizedRow`.
        onSome: (row): ReadonlyArray<SessionEvent> =>
          Option.match(nonEmpty(row.id), {
            onNone: () => [],
            onSome: (id) => [{
              _tag: "Compaction",
              compactionId: replayedCompactionId(id),
              status: "completed",
              summary: Option.getOrUndefined(Option.map(nonEmpty(row.summary), (text) => [Content.text(text)]))
            }]
          })
      }),
    permission: (request) => {
      const isNew = !tools.has(request.tool_call_id)
      const state = tool(request.tool_call_id, request.tool_name)
      state.arguments = Option.none()
      state.input = Option.some(request.input)
      state.hunks = Tools.hunksByFile(request.diffs)
      const patch: ToolCallPatch = { ...describe(request.tool_call_id, state), status: "pending" }
      const options: Array<PermissionChoice> = [
        { optionId: PERMISSION_ALLOW, name: "Allow", kind: "allow_once" },
        ...Arr.map(request.permission_suggestions ?? [], (suggestion): PermissionChoice => ({
          optionId: `${PERMISSION_ALWAYS_PREFIX}${suggestion.id}`,
          name: suggestion.text,
          kind: "allow_always"
        })),
        { optionId: PERMISSION_REJECT, name: "Reject", kind: "reject_once" }
      ]
      const events: Array<SessionEvent> = [{ _tag: "ToolCall", patch }]
      if (isNew && Option.isSome(state.input)) {
        const plan = Tools.planFromInput(state.name, state.input.value)
        if (Option.isSome(plan)) events.push(planEvent(plan.value))
      }
      return {
        events,
        request: {
          title: patch.title ?? request.tool_name,
          toolCall: patch,
          options
        }
      }
    },
    finishTurn: (stopReason) => {
      const events: Array<SessionEvent> = []
      for (const [id, state] of tools) {
        if (state.finished) continue
        state.finished = true
        events.push({
          _tag: "ToolCall",
          patch: {
            toolCallId: id,
            status: stopReason === "cancelled" ? "cancelled" : stopReason === "error" ? "failed" : "completed"
          }
        })
      }
      tools.clear()
      seen.clear()
      return events
    },
    finishReplay: (live) => {
      const events: Array<SessionEvent> = []
      for (const [id, state] of tools) {
        if (state.finished || live(id)) continue
        const presented = Option.getOrElse(state.presented, () => presentation(state))
        events.push({
          _tag: "ToolCall",
          patch: {
            toolCallId: id,
            status: "cancelled",
            content: [...presented.content, { _tag: "Content", content: Content.text(NO_STORED_RESULT) }]
          }
        })
      }
      tools.clear()
      seen.clear()
      return events
    },
    isOpen: (id) => tools.get(id)?.finished === false
  }
}
