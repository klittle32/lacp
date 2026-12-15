/**
 * Turns an lacp trace log into sanitized Letta frames for test fixtures.
 *
 * With raw wire capture enabled lacp logs every App Server frame it receives (`letta <-`) and
 * every command it sends (`letta ->`). Those lines hold prompts, tool input
 * and output, file paths and sometimes credentials. {@link captureFrames}
 * reads them back and keeps only what a fixture needs: the structure, the
 * frame and message types, the statuses and the ids.
 *
 * The sanitizer is an allow-list. A string survives only when its key is in
 * {@link KEPT} (or ends in `id`, `ids` or `_at`), every object above it is a
 * known protocol container ({@link STRUCTURE}), and the value itself looks
 * like an identifier. Anything else, including a field Letta adds tomorrow,
 * becomes a placeholder.
 */
import {
  Array as Arr,
  Channel,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Predicate,
  Record as Rec,
  Result,
  Schema,
  Stream,
  String as Str
} from "effect"

/** One frame from a trace log: `received` from Letta (`letta <-`) or `sent` to it (`letta ->`). */
export interface CapturedFrame {
  readonly direction: "received" | "sent"
  readonly frame: unknown
}

/** Stands in for text: prompts, messages, tool input and output, descriptions. */
export const TEXT = "<redacted>"
/** Stands in for a file path. */
export const PATH = "/redacted/path"
/** Stands in for anything credential-like. */
export const SECRET = "<secret>"

/** Keys whose string values are kept verbatim (inside known containers, when the value looks like an identifier). */
const KEPT: ReadonlySet<string> = new Set([
  "type",
  "message_type",
  "subtype",
  "kind",
  "role",
  "mode",
  "status",
  "stop_reason",
  "disposition",
  "behavior",
  "event_type",
  "backend",
  "otid",
  "tool_name",
  "idempotency_key",
  "date",
  "model",
  "handle",
  "model_handle",
  "provider_type",
  "reasoning_effort",
  "effort",
  "letta_code_version",
  "current_permission_mode",
  "media_type",
  "mimeType",
  "supported_commands",
  "applied_to",
  // Compaction: why it ran and where its summary came from (`context_window_limit`, `transcript`).
  "trigger",
  "summary_source"
])

/** Keys kept only under one parent: a tool's name is structure, an agent's or a skill's name is not. */
const KEPT_UNDER: ReadonlySet<string> = new Set(["tool_call.name", "tool_calls.name", "client_toolset.include"])

/**
 * Letta Code's own JSON payloads that travel inside a string: the receipt of
 * `AskUserQuestion` (a tool return) and the answer to it. Tool output is
 * opaque, so these are recognized by the exact `type` and nothing else.
 */
const RECEIPT_TYPES: ReadonlySet<string> = new Set(["ask_user_question", "ask_user_question_response"])
/** What a receipt keeps besides its shape: which payload it is, the tool call it belongs to, and how it was answered. */
const RECEIPT_KEPT: ReadonlySet<string> = new Set(["type", "toolCallId", "status"])

/**
 * Protocol containers: an object under one of these keys may hold kept fields.
 * An object under any other key (a tool's `input`, a request `body`) is
 * opaque: its shape is kept and every string in it is replaced.
 */
const STRUCTURE: ReadonlySet<string> = new Set([
  "runtime",
  "runtimes",
  "delta",
  "device_status",
  "loop_status",
  "request",
  "payload",
  "decision",
  "tool_call",
  "tool_calls",
  "subagents",
  "queue",
  "removed",
  "usage",
  "agent",
  "conversation",
  "conversations",
  "messages",
  "entries",
  "model_settings",
  "llm_config",
  "reasoning",
  "event_data",
  "compaction_stats",
  "mod_commands",
  "current_available_skills",
  "permission_suggestions",
  "created",
  "capabilities",
  "diffs",
  "hunks",
  "lines",
  "content",
  "source",
  "result",
  "updates",
  "external_tools",
  "tools",
  "client_info",
  "create_conversation",
  "client_toolset"
])

const ID_KEY = /(?:^|_)ids?$/
const TIMESTAMP_KEY = /_at$/
/** A key that names a credential (`token`, but not the `prompt_tokens` counts). */
const CREDENTIAL_KEY = /pass(?:word|phrase)|secret|token(?!s)|api[_-]?key|authori[sz]ation|credential|cookie|bearer/i
/** A value shaped like a credential, whatever its key. */
const CREDENTIAL_VALUE =
  /(?:^|[^A-Za-z0-9])(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.|Bearer\s|-----BEGIN/
const PATH_VALUE = /^(?:~|\.{1,2})?[/\\]|^[A-Za-z]:[/\\]|^file:/
/** What a kept value may look like: an identifier, an enum member, a timestamp or a model handle. */
const IDENTIFIER_VALUE = /^[\w.:@/+-]{0,128}$/
/** A key that is safe to keep as an object's key; a path or a sentence used as a key is not. */
const PLAIN_KEY = /^[\w.:-]{1,64}$/

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const encodeJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const keptKey = (parent: string, key: string) =>
  KEPT.has(key) || ID_KEY.test(key) || TIMESTAMP_KEY.test(key) || KEPT_UNDER.has(`${parent}.${key}`)

/** The kept fields of a Letta receipt; empty for any other JSON. */
const receiptFields = (json: unknown): { readonly [key: string]: unknown } =>
  Predicate.isObject(json) && Predicate.isString(json.type) && RECEIPT_TYPES.has(json.type)
    ? Rec.filter(
      json,
      (value, key) =>
        RECEIPT_KEPT.has(key) && Predicate.isString(value) && IDENTIFIER_VALUE.test(value) &&
        !CREDENTIAL_VALUE.test(value) && !PATH_VALUE.test(value)
    )
    : {}

/** JSON carried in a string, sanitized as an opaque object; a Letta receipt keeps {@link RECEIPT_KEPT}. */
const sanitizeJson = (json: object, key: string): unknown => {
  const sanitized = sanitize(json, key, key, false)
  return Predicate.isObject(sanitized) ? { ...sanitized, ...receiptFields(json) } : sanitized
}

/** The placeholder for a string that is not kept; JSON carried in a string (tool arguments) keeps its shape. */
const redact = (key: string, value: string): string => {
  if (value === "") return value
  if (CREDENTIAL_KEY.test(key)) return SECRET
  return pipe(
    decodeJson(value),
    Option.filter(Predicate.isObjectOrArray),
    Option.flatMap((json) => encodeJson(sanitizeJson(json, key))),
    Option.getOrElse(() => CREDENTIAL_VALUE.test(value) ? SECRET : PATH_VALUE.test(value) ? PATH : TEXT)
  )
}

const sanitizeString = (parent: string, key: string, value: string, structural: boolean): string =>
  structural && keptKey(parent, key) && !CREDENTIAL_KEY.test(key) && !CREDENTIAL_VALUE.test(value) &&
    !PATH_VALUE.test(value) && IDENTIFIER_VALUE.test(value)
    ? value
    : redact(key, value)

/**
 * Sanitizes the value at `key` inside the object at `parent`. `structural` is
 * true while every object above is a protocol container; an array stands for
 * its items.
 */
const sanitize = (value: unknown, parent: string, key: string, structural: boolean): unknown => {
  if (Predicate.isString(value)) return sanitizeString(parent, key, value, structural)
  if (Arr.isArray(value)) return Arr.map(value, (item) => sanitize(item, parent, key, structural))
  if (Predicate.isObject(value)) return sanitizeObject(value, key, structural && STRUCTURE.has(key))
  // Numbers and booleans carry no text; under a credential key they go all the same.
  return Predicate.isNotNullish(value) && CREDENTIAL_KEY.test(key) ? SECRET : value
}

const sanitizeObject = (record: { readonly [key: string]: unknown }, key: string, structural: boolean): unknown =>
  pipe(
    Rec.toEntries(record),
    Arr.map(([child, value], index): [string, unknown] => [
      PLAIN_KEY.test(child) ? child : `<key-${index}>`,
      sanitize(value, key, child, structural)
    ]),
    Rec.fromEntries
  )

/** Sanitizes one frame or command: see the module comment for what survives. */
export const sanitizeFrame = (frame: unknown): unknown =>
  Predicate.isObject(frame) ? sanitizeObject(frame, "", true) : sanitize(frame, "", "", false)

// Check only the discriminator. A capture must keep fields and frame types lacp doesn't yet understand.
const isFrame = Schema.is(Schema.Struct({ type: Schema.String.check(Schema.isPattern(/\S/)) }))
// Only the first message names the event. A later value can be a user-supplied request id.
const FIRST_MESSAGE = /(?:^| )message=/
const TRACE = /^"letta (<-|->)(?:"( message=)?|$)/
const BARE_WORD = /^\S*/

/** The logfmt value at the start of `text`: a JSON-quoted string, or a bare word. */
const logfmtValue = (text: string): Option.Option<string> => {
  if (!Str.startsWith(text, "\"")) return Option.fromNullishOr(BARE_WORD.exec(text)?.[0])
  let end = 1
  while (end < text.length && text[end] !== "\"") end += text[end] === "\\" ? 2 : 1
  if (end + 1 < text.length && text[end + 1] !== " ") return Option.none()
  return decodeJsonString(Str.slice(text, 0, end + 1))
}

class InvalidLettaFrame extends Schema.TaggedError<InvalidLettaFrame, { readonly brand: unique symbol }>()(
  "InvalidLettaFrame",
  { line: Schema.Int }
) {
  override get message() {
    return `Invalid Letta frame at line ${this.line}. Record a new trace with LACP_CAPTURE_WIRE=true and LACP_LOG_LEVEL=trace.`
  }
}

class InvalidTraceEncoding extends Schema.TaggedError<InvalidTraceEncoding, { readonly brand: unique symbol }>()(
  "InvalidTraceEncoding",
  {}
) {
  override get message() {
    return "The trace contains invalid UTF-8. Record a new trace before replacing the fixture."
  }
}

const isEncodingError = Schema.is(Schema.Struct({ code: Schema.Literal("ERR_ENCODING_INVALID_ENCODED_DATA") }))

/** Ignore unrelated log lines, but never publish only the readable subset of a Letta trace. */
export const sanitizedFrames = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) =>
  bytes.pipe(
    // Stream.decodeText substitutes U+FFFD. Use the strict channel so corrupt bytes cannot become a valid frame.
    Stream.pipeThroughChannel(Channel.decodeText<E, unknown>("utf-8", { fatal: true })),
    Stream.catchDefect((error) => isEncodingError(error) ? Stream.fail(new InvalidTraceEncoding()) : Stream.die(error)),
    Stream.splitLines,
    Stream.zipWithIndex,
    Stream.filterMapEffect(([line, index]) => {
      const first = FIRST_MESSAGE.exec(line)
      if (first === null) return Effect.succeed(Result.failVoid)
      const message = Str.slice(line, first.index + first[0].length)
      const match = TRACE.exec(message)
      if (match === null) return Effect.succeed(Result.failVoid)
      const frame = match[2] === undefined ? Option.none() : pipe(
        logfmtValue(Str.slice(message, match[0].length)),
        Option.flatMap(decodeJson),
        Option.filter(isFrame)
      )
      if (Option.isNone(frame)) return Effect.fail(new InvalidLettaFrame({ line: index + 1 }))
      return Effect.succeed(Result.succeed<CapturedFrame>({
        direction: match[1] === "<-" ? "received" : "sent",
        frame: sanitizeFrame(frame.value)
      }))
    })
  )

const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

class NoLettaFrames extends Schema.TaggedError<NoLettaFrames, { readonly brand: unique symbol }>()(
  "NoLettaFrames",
  { message: Schema.String }
) {}

/** Publish a nonempty fixture only after its writer has closed. */
export const captureFrames = Effect.fn("captureFrames")(function*(log: string, out: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Create the file privately from the first byte. Renaming publishes its mode too.
  const directory = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(out) })
  const temporary = path.join(directory, "frames.json")
  const counts = yield* Effect.scoped(Effect.gen(function*() {
    const encoder = new TextEncoder()
    const destination = yield* fs.open(temporary, { flag: "wx", mode: 0o600 })
    const write = (text: string) => destination.writeAll(encoder.encode(text))
    let total = 0
    let received = 0
    yield* write("[")
    yield* sanitizedFrames(fs.stream(log)).pipe(Stream.runForEach(Effect.fnUntraced(function*(item) {
      const encoded = yield* encodeFixture(item)
      yield* write(`${total === 0 ? "" : ","}\n${encoded}`)
      total++
      if (item.direction === "received") received++
    })))
    if (total === 0) {
      return yield* new NoLettaFrames({
        message: `No Letta frames in ${log}. Record a new trace with LACP_CAPTURE_WIRE=true and LACP_LOG_LEVEL=trace.`
      })
    }
    yield* write("\n]\n")
    return { received, total }
  }))
  yield* fs.rename(temporary, out)
  return counts
}, Effect.scoped)
