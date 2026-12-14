/**
 * The frames Letta Code sends when its model asks the user a question, taken
 * from `fixtures/question-frames.json` (see `question-frames.test.ts` for how
 * it was captured), and what lacp sends back.
 *
 * The capture is sanitized: the questions are `<redacted>`. {@link posting}
 * puts a test's own questions and tool call id into the captured frames, so a
 * test replays what Letta really sent with text it can assert on.
 */
import { NodeServices } from "@effect/platform-node"
import {
  Array as Arr,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Predicate,
  Record as Rec,
  Ref,
  Schema,
  String as Str
} from "effect"
import { isInput } from "./AcpClient.ts"
import * as Fake from "./FakeLetta.ts"

export interface CapturedFrame {
  readonly direction: string
  readonly frame: any
}

/** A question as Letta's tool takes it. */
export interface AskedQuestion {
  readonly question: string
  readonly header: string
  readonly multiSelect?: boolean
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
}

const Fixture = Schema.fromJsonString(Schema.Array(Schema.Struct({ direction: Schema.String, frame: Schema.Any })))
const Json = Schema.fromJsonString(Schema.Any)
const encodeJson = Schema.encodeEffect(Json)
const decodeJson = Schema.decodeEffect(Json)

/** Every frame of the fixture, in order. */
export const fixture: Effect.Effect<ReadonlyArray<CapturedFrame>> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("../fixtures/question-frames.json", import.meta.url))
  return yield* Schema.decodeEffect(Fixture)(yield* fs.readFileString(file))
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie)

/** Whether a captured frame is a prompt or an answer lacp sent. */
export const isSentInput = (captured: CapturedFrame) => captured.direction === "sent" && captured.frame.type === "input"

/**
 * The fixture's two exchanges, each from the prompt lacp sent to the end of
 * the turn Letta ran for the answer: one question with one choice, then two
 * questions (one choice, several choices).
 */
export const exchanges = Effect.map(fixture, (frames) => {
  const prompts = pipe(
    frames,
    Arr.map((captured, index) => ({ captured, index })),
    Arr.filter(({ captured }) => isSentInput(captured)),
    Arr.map(({ index }) => index)
  )
  // Each exchange sends two inputs: the prompt, then the answer.
  const second = prompts[2] ?? frames.length
  return { single: Arr.take(frames, second), two: Arr.drop(frames, second) }
})

const POSTING = [
  "approval_request_message",
  "approval_classification_end",
  "client_tool_start",
  "client_tool_end",
  "tool_return_message"
]

export const isDelta = (captured: CapturedFrame, messageType: string) =>
  captured.direction === "received" && captured.frame.type === "stream_delta" &&
  captured.frame.delta.message_type === messageType

/** Replaces every occurrence of the captured tool call id, wherever a frame carries it. */
export const renamed = (value: unknown, from: string, to: string): unknown => {
  if (Predicate.isString(value)) return Str.replaceAll(from, to)(value)
  if (Arr.isArray(value)) return Arr.map(value, (item) => renamed(item, from, to))
  if (Predicate.isObject(value)) return Rec.map(value, (item) => renamed(item, from, to))
  return value
}

/**
 * Captured frames with `questions` in place of the redacted ones: in the
 * model's tool call, the tool's start, and the receipt the tool returns. The
 * receipt is Letta's: its captured fields stay.
 */
export const withQuestions = (frames: ReadonlyArray<CapturedFrame>, questions: ReadonlyArray<AskedQuestion>) =>
  Effect.gen(function*() {
    const args = yield* encodeJson({ questions })
    const out = new Array<CapturedFrame>()
    for (const captured of frames) {
      if (captured.direction !== "received" || captured.frame.type !== "stream_delta") {
        out.push(captured)
        continue
      }
      const delta = { ...captured.frame.delta }
      if (delta.message_type === "approval_request_message") delta.tool_call = { ...delta.tool_call, arguments: args }
      if (delta.message_type === "client_tool_start") delta.tool_args = args
      if (delta.message_type === "tool_return_message") {
        const receipt = yield* encodeJson({ ...(yield* decodeJson(delta.tool_return)), questions })
        delta.tool_return = receipt
        delta.tool_returns = Arr.map(delta.tool_returns as Array<any>, (item) => ({
          ...item,
          tool_call_id: delta.tool_call_id,
          status: "success",
          tool_return: receipt
        }))
      }
      out.push({ direction: captured.direction, frame: { ...captured.frame, delta } })
    }
    return out
  }).pipe(Effect.orDie)

/**
 * The deltas Letta sent for one call of its question tool, from the model's
 * tool call to the tool's return (the receipt), with `questions` asked under
 * `toolCallId`. They are the captured frames of the fixture's first exchange;
 * only the redacted text, the tool call's id and the run are replaced.
 */
export const posting = (toolCallId: string, questions: ReadonlyArray<AskedQuestion>, run = "local-run-1") =>
  Effect.gen(function*() {
    const { single } = yield* exchanges
    const captured = Arr.filter(single, (frame) => Arr.some(POSTING, (type) => isDelta(frame, type)))
    const original: string = Option.getOrThrow(Arr.findFirst(captured, (f) => isDelta(f, "client_tool_start"))).frame
      .delta.tool_call_id
    return Arr.map(yield* withQuestions(captured, questions), ({ frame }) => {
      const delta = renamed(frame.delta, original, toolCallId) as Record<string, unknown>
      return { ...frame, delta: delta["run_id"] === undefined ? delta : { ...delta, run_id: run } }
    })
  })

/** Emits {@link posting} into `conversation`. */
export const post = (
  fake: Fake.FakeLetta,
  conversation: string,
  toolCallId: string,
  questions: ReadonlyArray<AskedQuestion>,
  run?: string
) =>
  Effect.gen(function*() {
    for (const frame of yield* posting(toolCallId, questions, run)) {
      yield* fake.emit(Fake.captured(conversation, frame))
    }
  })

const OPEN = "<ask-user-question-response>"
const CLOSE = "</ask-user-question-response>"

export const contentOf = (command: any): string => {
  const content = command.payload?.messages?.[0]?.content
  return Predicate.isString(content) ? content : ""
}

/** Whether a command lacp sent to Letta is the message that answers (or dismisses) questions. */
export const isAnswer = (command: any): boolean =>
  isInput(command) && Str.startsWith("<task-notification>")(contentOf(command))

/** Whether a command is the answer to the questions of `toolCallId`. */
export const isAnswerTo = (toolCallId: string) => (command: any): boolean =>
  isAnswer(command) && Str.includes(`<task-id>${toolCallId}</task-id>`)(contentOf(command))

/** The reply inside an answer message: what Letta Code reads out of the notification. */
export const replyIn = (command: any): Effect.Effect<any> =>
  pipe(
    contentOf(command),
    Str.split(OPEN),
    (parts) => parts[1] ?? "",
    Str.split(CLOSE),
    (parts) => parts[0],
    Str.replaceAll("&lt;", "<"),
    Str.replaceAll("&gt;", ">"),
    Str.replaceAll("&amp;", "&"),
    decodeJson,
    Effect.orDie
  )

/** The answer messages Letta was sent so far. */
export const answersSent = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(Effect.map((all) => Arr.filter(all as ReadonlyArray<any>, isAnswer)))

/**
 * The turn Letta runs for an answer message: its echo (a `user_message` with
 * the message's id, as captured), a reply of the model, and the turn's end.
 */
export const answerTurn = (
  fake: Fake.FakeLetta,
  conversation: string,
  command: any,
  reply: string,
  run = "local-run-answer"
) =>
  Effect.gen(function*() {
    const { single } = yield* exchanges
    const echoes = Arr.filter(single, (f) => isDelta(f, "user_message"))
    // The second echo of the exchange is the answer's; the first is the prompt's.
    const echo = Option.getOrThrow(Arr.get(echoes, 1)).frame
    yield* fake.emit(Fake.captured(conversation, {
      ...echo,
      delta: {
        ...echo.delta,
        content: contentOf(command),
        otid: command.payload.messages[0].client_message_id
      }
    }))
    yield* fake.emit(Fake.delta(conversation, {
      message_type: "assistant_message",
      id: `reply-${run}`,
      content: reply,
      run_id: run
    }))
    yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: run }))
  })
