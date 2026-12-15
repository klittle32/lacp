/**
 * A conversation's stored messages, read from Letta's App Server a page at a
 * time, newest first.
 *
 * Letta Code sends no answer over 4 MiB (see `Dropped.ts`), and a stored
 * message can be larger than that alone: Letta Code keeps an image of up to
 * 5 MiB of base64 in its row. So a page that is not answered is asked for
 * again with fewer rows, down to one, and a row that is not returned alone is
 * left out and read past.
 *
 * Reading past a row needs its id, which Letta never returned. The
 * conversation's record lists the ids of its messages
 * (`in_context_message_ids`), in order, and `before` takes any of them: the
 * id listed before the last row read is the missing row's. A history whose
 * ids are not listed there (one that is longer than the agent's context, on
 * a backend that keeps it) cannot be read past such a row, and the read ends
 * there and says so.
 */
import { Array as Arr, type Duration, Effect, Equal, Option, Predicate, Schema, String as Str } from "effect"
import type { LettaConnection } from "./AppServer.ts"
import * as Dropped from "./Dropped.ts"
import type { LettaDisconnected, LettaRequestFailed } from "./Errors.ts"
import { ConversationMessagesListResponse } from "./Protocol.ts"

/** How many messages Letta is asked for at a time. */
export const PAGE_SIZE = 100

/** How many rows a page asks for: the next fewer after an answer Letta dropped. */
const LIMITS = [PAGE_SIZE, 10, 1] as const

/**
 * How many ids are tried to get past one place Letta returns nothing for. Each
 * try that is dropped too is one more missing message next to the first, and
 * costs the wait for a dropped answer.
 */
const SKIP_ATTEMPTS = 10

/** One place in a conversation's history. */
export type Entry =
  | { readonly _tag: "Row"; readonly row: unknown }
  /** A message Letta did not return. */
  | { readonly _tag: "Unreadable" }

const UNREADABLE: Entry = { _tag: "Unreadable" }

export interface Read {
  /** The history, newest first. */
  readonly entries: ReadonlyArray<Entry>
  /** The conversation holds older messages than these: the read ended at the number of rows asked for. */
  readonly more: boolean
  /** A missing message or invalid cursor prevented reading further back. */
  readonly blocked: boolean
}

export interface ReadOptions {
  /** How many rows to read at most. */
  readonly rows: number
  /** How long an answer may trail the request sent after it (see `Dropped.orDropped`). */
  readonly grace: Duration.Duration
}

/** The conversation's record, for the ids of its messages only. */
const MessageIds = Schema.Struct({
  success: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  conversation: Schema.optional(Schema.NullOr(Schema.Struct({
    in_context_message_ids: Schema.optional(Schema.NullOr(Schema.Array(Schema.String)))
  })))
})

const idOf = (row: unknown): Option.Option<string> =>
  Predicate.hasProperty(row, "id") && Predicate.isString(row.id) ? Option.some(row.id) : Option.none()

/** The first `rows` rows of `entries`, with what lies between them. */
const upTo = (entries: ReadonlyArray<Entry>, rows: number): ReadonlyArray<Entry> => {
  const kept: Array<Entry> = []
  let count = 0
  for (const entry of entries) {
    if (count === rows) break
    kept.push(entry)
    if (entry._tag === "Row") count += 1
  }
  return kept
}

/**
 * The latest `options.rows` messages of the conversation, newest first, with
 * a mark at each place where Letta returned nothing. No row is returned twice.
 */
export const read = Effect.fnUntraced(function*(
  conn: LettaConnection,
  conversationId: string,
  options: ReadOptions
): Effect.fn.Return<Read, LettaRequestFailed | LettaDisconnected> {
  const entries: Array<Entry> = []
  // A single message id can span several rows. Only compare with earlier pages,
  // preserving distinct chunks and repeated text within the same page.
  const seen = new Map<string, Array<unknown>>()
  const alreadyRead = (row: unknown) => {
    const id = idOf(row)
    const prior = Option.isSome(id) ? seen.get(id.value) : undefined
    return prior !== undefined && Arr.some(prior, (previous) => Equal.equals(previous, row))
  }
  let count = 0

  /** One page, or none when Letta dropped its answer. */
  const page = (limit: number, before: Option.Option<string>) =>
    Dropped.orDropped(
      conn,
      options.grace,
      conn.call(
        (request_id) => ({
          type: "conversation_messages_list",
          request_id,
          conversation_id: conversationId,
          query: { limit, order: "desc", ...(Option.isSome(before) ? { before: before.value } : {}) }
        }),
        ConversationMessagesListResponse,
        { timeout: "60 seconds" }
      )
    )

  /** Fetch the oldest-first id list lazily, at most once per read. */
  const messageIds = yield* Effect.cached(
    conn.call(
      (request_id) => ({ type: "conversation_retrieve", request_id, conversation_id: conversationId }),
      MessageIds
    ).pipe(
      Effect.map((response) => response.conversation?.in_context_message_ids ?? []),
      Effect.orElseSucceed((): ReadonlyArray<string> => [])
    )
  )

  /**
   * Reads past the row older than `from` (the oldest row read, none when the
   * newest row is the missing one), which Letta did not return alone: the page
   * that follows the missing rows, `"start"` when the history begins with
   * them, and `"blocked"` when there is no way past.
   */
  const skip = Effect.fnUntraced(function*(from: Option.Option<string>) {
    entries.push(UNREADABLE)
    const ids = yield* messageIds
    // A message can be stored as several rows, whose ids begin with the message's.
    const at = Option.match(from, {
      onNone: () => Option.some(ids.length),
      onSome: (id) => Arr.findFirstIndex(ids, (listedId) => id === listedId || Str.startsWith(id, `${listedId}:`))
    })
    if (Option.isNone(at)) return "blocked" as const
    // Rows of the same message as the oldest row read come first: the missing one may be among them.
    const first = Option.exists(from, (id) => ids[at.value] !== id) ? at.value : at.value - 1
    for (let index = first; index >= 0 && first - index < SKIP_ATTEMPTS; index--) {
      const answer = yield* page(1, Option.fromUndefinedOr(ids[index]))
      if (Option.isNone(answer)) {
        // The row before this one is not returned either.
        entries.push(UNREADABLE)
        continue
      }
      if (answer.value.messages.length === 0 && answer.value.has_more !== true) return "start" as const
      // Letta's local backend ignores a cursor that is no row's id and answers from the newest row.
      if (answer.value.messages.length > 0 && Arr.every(answer.value.messages, alreadyRead)) continue
      return answer.value
    }
    return "blocked" as const
  })

  let step = 0
  /**
   * How many places are still to be read with each number of rows before the
   * next larger is tried again: as many as the dropped page asked for, since
   * what made it too large is among them.
   */
  const owed = Arr.map(LIMITS, () => 0)
  // A page-size retry can reuse a cursor. Only remember cursors from
  // successful pages that actually asked us to advance.
  const cursors = new Set<string>()
  let emptyPages = 0
  let before = Option.none<string>()
  while (true) {
    const read = entries.length
    // The one-row lookahead must follow empty pages and validate cursors too.
    const probing = count >= options.rows
    const limit = probing ? 1 : LIMITS[step] ?? 1
    let answer = yield* page(limit, before)
    if (Option.isNone(answer)) {
      if (probing) return { entries, more: true, blocked: false }
      if (step < LIMITS.length - 1) {
        step += 1
        owed[step] = limit
        yield* Effect.logInfo(
          `Letta sent no answer to a history page of ${limit} messages (over ${Dropped.FRAME_LIMIT}?); asking for fewer`
        )
        continue
      }
      yield* Effect.logWarning(
        `Letta did not return a stored message of conversation ${conversationId}, most likely because it is over ${Dropped.FRAME_LIMIT}; reading past it`
      )
      const past = yield* skip(before)
      if (past === "blocked") {
        yield* Effect.logWarning(`Found no way to read the messages of conversation ${conversationId} before it`)
        return { entries, more: false, blocked: true }
      }
      if (past === "start") return { entries, more: false, blocked: false }
      answer = Option.some(past)
    }
    if (Option.isNone(answer)) continue
    const next = answer.value.has_more === true
      ? Option.fromNullishOr(answer.value.next_before).pipe(Option.filter(Str.isNonEmpty))
      : Option.none<string>()
    const repeated = Option.exists(next, (cursor) => cursors.has(cursor))
    const start = entries.length
    for (const row of answer.value.messages) {
      if (alreadyRead(row)) continue
      entries.push({ _tag: "Row", row })
      count++
    }
    emptyPages = entries.length === start ? emptyPages + 1 : 0
    for (let i = start; i < entries.length; i++) {
      const entry = entries[i]
      if (entry?._tag !== "Row") continue
      const id = idOf(entry.row)
      if (Option.isNone(id)) continue
      const prior = seen.get(id.value)
      if (prior === undefined) seen.set(id.value, [entry.row])
      else prior.push(entry.row)
    }
    if (count > options.rows) return { entries: upTo(entries, options.rows), more: true, blocked: false }
    for (const index of owed.keys()) owed[index] = (owed[index] ?? 0) - (entries.length - read)
    while (step > 0 && (owed[step] ?? 0) <= 0) step -= 1
    if (answer.value.has_more !== true) return { entries, more: false, blocked: false }
    if (Option.isNone(next) || repeated || emptyPages >= SKIP_ATTEMPTS) {
      yield* Effect.logWarning("Stopping history replay because Letta pagination made no progress")
      return { entries, more: false, blocked: true }
    }
    cursors.add(next.value)
    before = next
  }
})
