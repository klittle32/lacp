/**
 * Letta Code's questions to the user (`AskUserQuestion`), as an App Server
 * client sees them. Seen on Letta Code 0.34.98; the exchange is the one its
 * package exports for clients (`@letta-ai/letta-code/ask-user-question`).
 *
 * - The tool is offered to the model only when a prompt asks for it
 *   ({@link toolSelection}).
 * - It does not wait. Letta runs it without asking for approval, and it
 *   returns at once with a _receipt_: the questions and the tool call's id.
 *   The model goes on, and its turn usually ends.
 * - The answer is a user message that holds a `<task-notification>` with the
 *   receipt's questions and either the answers or `dismissed`
 *   ({@link notification}). Letta runs a turn for it, like for any message.
 *
 * So no `control_request` is involved, and there is nothing in Letta to
 * withdraw: a question nobody answers stays unanswered.
 */
import { Array as Arr, Effect, Option, pipe, Record as Rec, Schema, String as Str } from "effect"
import type { Question, QuestionAnswer, QuestionRequest } from "../domain/Events.ts"
import { opt } from "../SchemaUtil.ts"

/** The tool's name, as the model and the stream know it. */
export const TOOL = "AskUserQuestion"

/**
 * What a prompt's `input` carries so that the model may ask questions, or may
 * not. `client_toolset.include` adds the tool to the conversation's toolset
 * for that turn; without it Letta Code does not offer the tool at all.
 */
export const toolSelection = (ask: boolean) =>
  ask
    ? { exclude_interactive_tools: false, client_toolset: { include: [TOOL] } }
    : { exclude_interactive_tools: true }

const LettaQuestion = Schema.Struct({
  question: Schema.String,
  header: Schema.String,
  multiSelect: opt(Schema.Boolean),
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.String }))
})

const ReceiptFields = {
  version: Schema.Literal(2),
  toolCallId: Schema.String,
  questions: Schema.NonEmptyArray(LettaQuestion)
}

/** What the tool returns: the questions it posted. */
export const Receipt = Schema.Struct({ type: Schema.Literal("ask_user_question"), ...ReceiptFields })
export type Receipt = typeof Receipt.Type

/** The reply Letta Code reads out of the notification; it repeats the receipt's questions. */
const Response = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ask_user_question_response"),
    ...ReceiptFields,
    status: Schema.Literal("answered"),
    /** One answer per question, by the question's text; none may be empty. */
    answers: Schema.Record(Schema.String, Schema.String)
  }),
  Schema.Struct({
    type: Schema.Literal("ask_user_question_response"),
    ...ReceiptFields,
    status: Schema.Literal("dismissed")
  })
])

const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Receipt))
const encodeResponse = Schema.encodeEffect(Schema.fromJsonString(Response))

/** The receipt in a tool's result, if the result is one. */
export const receiptOf = (toolName: string, toolReturn: string): Option.Option<Receipt> =>
  toolName === TOOL ? decodeReceipt(toolReturn) : Option.none()

/** Letta keys answers by text alone. Two equal questions cannot have
 * distinct answers, even when their headers or choices differ. */
export const ambiguous = (receipt: Receipt) => {
  const questions = Arr.map(receipt.questions, (item) => item.question)
  return Arr.dedupe(questions).length !== questions.length
}

/** The questions as the client is asked them. A choice's value is its label: Letta has no other name for it. */
export const request = (receipt: Receipt): QuestionRequest => ({
  toolCallId: receipt.toolCallId,
  questions: Arr.map(receipt.questions, (question): Question => ({
    header: question.header,
    question: question.question,
    multiSelect: question.multiSelect === true,
    choices: pipe(
      question.options,
      Arr.dedupeWith((a, b) => a.label === b.label),
      Arr.map((option) => ({ value: option.label, label: option.label, description: option.description }))
    )
  }))
})

/** The questions as plain text, for the tool call that asked them. */
export const summary = (receipt: Receipt): string =>
  pipe(
    receipt.questions,
    Arr.map((question) =>
      pipe(
        question.options,
        Arr.map((option) => `- ${option.label}: ${option.description}`),
        Arr.prepend(question.question),
        Arr.join("\n")
      )
    ),
    Arr.join("\n\n")
  )

/** What Letta is told for a question the user skipped while answering another. */
export const NO_ANSWER = "No answer given."

/**
 * One answer as Letta takes it, a string: the chosen labels, comma-separated
 * as Letta Code's own clients send several, and the user's own words after
 * them. For a question with one choice, the user's own words are the answer.
 */
const answerText = (question: Receipt["questions"][number], answer: QuestionAnswer | undefined): string => {
  const other = Option.filter(Option.map(Option.fromUndefinedOr(answer?.other), Str.trim), Str.isNonEmpty)
  const selected = answer?.selected ?? []
  if (question.multiSelect !== true) return Option.getOrElse(other, () => selected[0] ?? "")
  return Arr.join([...selected, ...Option.toArray(other)], ", ")
}

/**
 * The answers by question text, as the reply carries them, or none when no
 * question was answered. Letta Code rejects a reply that leaves a question
 * out, so one the user skipped is answered {@link NO_ANSWER}.
 */
export const answersOf = (
  receipt: Receipt,
  answers: ReadonlyArray<QuestionAnswer>
): Option.Option<Record<string, string>> => {
  if (ambiguous(receipt)) return Option.none()
  const texts = Arr.map(receipt.questions, (question, index) => answerText(question, answers[index]))
  if (Arr.every(texts, Str.isEmpty)) return Option.none()
  return Option.some(Rec.fromEntries(
    Arr.map(receipt.questions, (question, index): [string, string] => [question.question, texts[index] || NO_ANSWER])
  ))
}

const escapeXml = (text: string) =>
  pipe(text, Str.replaceAll("&", "&amp;"), Str.replaceAll("<", "&lt;"), Str.replaceAll(">", "&gt;"))

/**
 * The text of the user message that answers a receipt: `answers` by question
 * text, or none for questions the user dismissed. It is what Letta Code's
 * `prepareAskUserQuestionNotif` builds.
 */
export const notification = (receipt: Receipt, answers: Option.Option<Record<string, string>>) =>
  encodeResponse({
    type: "ask_user_question_response",
    version: 2,
    toolCallId: receipt.toolCallId,
    questions: receipt.questions,
    ...Option.match(answers, {
      onNone: () => ({ status: "dismissed" as const }),
      onSome: (given) => ({ status: "answered" as const, answers: given })
    })
  }).pipe(
    Effect.map((response) =>
      Arr.join([
        "<task-notification>",
        `<task-id>${escapeXml(receipt.toolCallId)}</task-id>`,
        `<summary>User ${Option.isSome(answers) ? "answered" : "dismissed"} your questions.</summary>`,
        `<ask-user-question-response>${escapeXml(response)}</ask-user-question-response>`,
        "</task-notification>"
      ], "\n")
    )
  )

/**
 * Whether a question asks the user to type a secret. A form is no place for
 * one (ACP forbids it), and Letta's questions are written by the model, so
 * this is a guess from the wording: an instruction to enter a credential.
 * Choosing between ways to authenticate is not one.
 */
export const asksForSecret = (receipt: Receipt): boolean =>
  Arr.some(
    receipt.questions,
    (question) =>
      /\b(?:enter|type|paste|provide|send|give|share|what(?:'s| is| are))\b[^.?!]*\b(?:password|passphrase|api[ _-]?key|secret key|access token|private key|credentials)\b/i
        .test(question.question)
  )
