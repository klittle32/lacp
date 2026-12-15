/**
 * Session ids, and the record lacp keeps of each session.
 *
 * A new session gets an id of lacp's own (`lacp-<uuid>`) and no Letta
 * conversation until its first prompt, so a client that opens a session only
 * to read its settings leaves nothing behind in Letta. T3 Code does that each
 * time it checks its providers. Once the conversation exists, the session's
 * record names it, so the session resumes and lists under its own id, in this
 * process and later ones.
 *
 * A record is one versioned JSON file per session in `~/.letta/lacp/sessions`
 * (`session-<sessionId>.json`). A session opened on a Letta conversation id
 * can have one too, under that id. `conversation-<conversationId>.json` is an
 * index entry from a conversation to the session whose record names it.
 *
 * The files are older than the record: lacp 0.2.4 and before wrote the bare
 * pair `{ sessionId, conversationId }` to both. A session file without a
 * `version` is such a pair and reads as a record, and the index entry is still
 * that pair, so old files resolve here and new ones resolve in an older lacp.
 *
 * To give the record a field, add an optional one to {@link Fields}: files
 * written before it decode without it, and that needs no new version. Fields
 * this lacp does not know are kept when it rewrites a record, so an older lacp
 * does not strip what a newer one stored. Raise {@link VERSION} only for a
 * change an older lacp must not read: it then ignores the record, with a
 * warning, and never overwrites it.
 *
 * A deleted session (`session/delete`) is forgotten here and nowhere else:
 * its Letta conversation is never touched. What is forgotten is the
 * conversation, by a `deletedAt` in the record under the conversation's own
 * id (`session-<conversationId>.json`), so every id the conversation has is
 * covered: its `lacp-` id, its own id, and any other session whose record
 * names it. That one file is the whole marker, written whole or not at all.
 * It never expires. A session that never had a conversation has nothing to
 * hide in a later process, so it is forgotten for this process only.
 */
import { Context, DateTime, Effect, FileSystem, Layer, Option, Path, Schema, Semaphore, String as Str } from "effect"
import { SecureRandom } from "effect/crypto/SecureRandom"
import { Host } from "../Host.ts"
import { SessionNotDeleted } from "./Errors.ts"

const PREFIX = "lacp-"

/** The record format this lacp writes, and the newest it reads. */
const VERSION = 1

const Fields = Schema.Struct({
  sessionId: Schema.String,
  /** The session's Letta conversation, once it has one. */
  conversationId: Schema.optionalKey(Schema.String),
  /**
   * The ids of the user messages that prompts with an idempotency key
   * inserted, oldest first (see PromptKeys.ts). A retry of one is answered
   * with its id and not sent to Letta again.
   */
  promptIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The session this one was forked from (`session/fork`), under the id the
   * client named. Letta keeps no link between the two conversations, so this
   * is the only record of it.
   */
  parentSessionId: Schema.optionalKey(Schema.String),
  /**
   * The additional workspace roots the session was last opened with (ACP
   * `additionalDirectories`, see Workspace.ts), which `session/list` reports.
   * A resume states its own roots, so these open nothing.
   */
  additionalDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The roots the conversation was last told, so that a later lacp tells it
   * only of a change. Absent when it was told nothing.
   */
  toldDirectories: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * When `session/delete` forgot the conversation this record is filed under
   * (an ISO time). Only its presence counts: the conversation is then not
   * listed, and no session id of it opens.
   */
  deletedAt: Schema.optionalKey(Schema.String)
})

/** What lacp remembers about one session. */
export type SessionRecord = typeof Fields.Type

/** The part of a record an upsert may set. Only {@link SessionIds.forget} sets `deletedAt`. */
export type SessionRecordFields = Omit<SessionRecord, "sessionId" | "deletedAt">

/** A record as stored: its version (absent in a pair written by lacp 0.2.4 or before), and any fields of a newer lacp. */
const Stored = Schema.StructWithRest(
  Schema.Struct({ version: Schema.optionalKey(Schema.Finite), ...Fields.fields }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)
type Stored = typeof Stored.Type
const StoredJson = Schema.fromJsonString(Stored)
const decodeStored = Schema.decodeUnknownEffect(StoredJson)
const encodeStored = Schema.encodeEffect(StoredJson)

/** A record without its keyed prompts. */
const withoutPrompts = ({ promptIds: _promptIds, ...rest }: Stored): Stored => rest

/** An index entry: the session whose record names a conversation. */
const IndexJson = Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String, conversationId: Schema.String }))
const decodeIndex = Schema.decodeUnknownEffect(IndexJson)
const encodeIndex = Schema.encodeEffect(IndexJson)

/** Ids that are safe to use as file names (Letta's and lacp's all are). */
const safe = (id: string) => /^[A-Za-z0-9_-]+$/.test(id)

export class SessionIds extends Context.Service<SessionIds, {
  /** A new session id. */
  readonly make: Effect.Effect<string>
  /** Whether lacp issued the id, so that it may have no conversation yet. */
  readonly isProvisional: (sessionId: string) => boolean
  /** The conversation a provisional session id stands for, once it has one. */
  readonly conversationOf: (sessionId: string) => Effect.Effect<Option.Option<string>>
  /** The provisional session id a conversation was created for, if any. */
  readonly sessionOf: (conversationId: string) => Effect.Effect<Option.Option<string>>
  /** Listing data for a Letta conversation, absent when deleted. */
  readonly listing: (conversationId: string) => Effect.Effect<Option.Option<SessionRecord>>
  /** Records that a provisional session now has a conversation. */
  readonly record: (sessionId: string, conversationId: string) => Effect.Effect<void>
  /** A session's record. None if it has none, or if its file cannot be read, is corrupt, or is a newer lacp's. */
  readonly read: (sessionId: string) => Effect.Effect<Option.Option<SessionRecord>>
  /**
   * Creates a session's record, or sets the given fields on the one it has, and
   * returns the result. A record that cannot be written still holds for this
   * process: the failure is only a warning.
   */
  readonly upsert: (sessionId: string, fields?: SessionRecordFields) => Effect.Effect<SessionRecord>
  /** Forgets a session's record, and its conversation's index entry. A file that cannot be removed is only a warning. */
  readonly remove: (sessionId: string) => Effect.Effect<void>
  /**
   * Forgets a session for good (`session/delete`) and returns the
   * conversation that was forgotten with it, if it had one. `conversationId`
   * is the conversation of the session while it was open, for a session whose
   * record could not be written.
   *
   * Unlike the rest of the store this fails when the marker cannot be saved,
   * and then nothing is forgotten: a session is never forgotten for this
   * process only to come back in the next. Forgetting twice changes nothing.
   */
  readonly forget: (
    sessionId: string,
    conversationId?: Option.Option<string>
  ) => Effect.Effect<Option.Option<string>, SessionNotDeleted>
  /** Whether the session, or the conversation behind it, was forgotten by {@link forget}. */
  readonly forgotten: (sessionId: string) => Effect.Effect<boolean>
}>()("lacp/agent/SessionIds") {
  static readonly layer = Layer.effect(
    SessionIds,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const crypto = yield* SecureRandom
      const directory = path.join(host.home, ".letta", "lacp", "sessions")
      const fileOf = (kind: "session" | "conversation", id: string) => path.join(directory, `${kind}-${id}.json`)

      /** Records read or written by this process. None is a record this process removed. */
      const records = new Map<string, Option.Option<Stored>>()
      /** The session whose record names a conversation, for the records above. */
      const sessions = new Map<string, string>()
      // A crash can leave a session file without its index. A loaded alias
      // is a fallback only after checking for a newer authoritative index.
      const loadedAliases = new Map<string, string>()
      /** Sessions whose file a newer lacp wrote. It is never overwritten. */
      const newer = new Set<string>()
      /** Files already warned about, so a bad one is reported once and not at each `session/list`. */
      const warned = new Set<string>()
      /** Forgotten sessions that have no file to say so: those without a conversation, for this process. */
      const dropped = new Set<string>()
      /** Changes to a record run one at a time: each reads the record it then writes. */
      const changes = yield* Semaphore.make(1)

      const warnOnce = (file: string, message: string) =>
        Effect.suspend(() => {
          if (warned.has(file)) return Effect.void
          warned.add(file)
          return Effect.logWarning(message)
        })

      /** A file's decoded content. None if there is no file, or (with a warning) if it cannot be read or decoded. */
      const readFile = <A>(file: string, decode: (text: string) => Effect.Effect<A, Schema.SchemaError>) =>
        fs.readFileString(file).pipe(
          Effect.flatMap(decode),
          Effect.asSome,
          Effect.catch((error) =>
            (error._tag === "PlatformError" && error.reason._tag === "NotFound"
              ? Effect.void
              : warnOnce(file, `Ignoring the session record ${file}: ${error.message}`)).pipe(
                Effect.as(Option.none<A>())
              )
          )
        )

      /** Writes a file whole: a reader never sees half of it. */
      const writeAtomically = Effect.fnUntraced(function*(file: string, text: string) {
        const temporary = `${file}.${yield* crypto.uuidV4()}.tmp`
        yield* fs.writeFileString(temporary, text).pipe(
          Effect.andThen(fs.rename(temporary, file)),
          Effect.onError(() => Effect.ignore(fs.remove(temporary)))
        )
      })

      const removeFile = (file: string) =>
        fs.remove(file).pipe(
          Effect.catch((error) =>
            error.reason._tag === "NotFound"
              ? Effect.void
              : Effect.logWarning(`Could not remove the session record ${file}: ${error.message}`)
          )
        )

      const remember = (record: Stored) => {
        records.set(record.sessionId, Option.some(record))
        // A session opened on its conversation's own id is not indexed: the conversation has no other id to list under.
        if (record.conversationId !== undefined && record.conversationId !== record.sessionId) {
          sessions.set(record.conversationId, record.sessionId)
        }
      }

      const load = Effect.fnUntraced(function*(sessionId: string) {
        const known = records.get(sessionId)
        if (known !== undefined) return known
        if (!safe(sessionId)) return Option.none<Stored>()
        const file = fileOf("session", sessionId)
        const stored = yield* readFile(file, decodeStored)
        // An upsert, forget or removal may have won while this cold read
        // was in flight. Never overwrite its record or its reverse index.
        const current = records.get(sessionId)
        if (current !== undefined) return current
        if (Option.isNone(stored)) return stored
        if (stored.value.sessionId !== sessionId) {
          yield* warnOnce(file, `Ignoring the session record ${file}: it is for session ${stored.value.sessionId}`)
          return Option.none<Stored>()
        }
        const version = stored.value.version ?? VERSION
        if (version > VERSION) {
          newer.add(sessionId)
          yield* warnOnce(
            file,
            `Ignoring the session record ${file}: a newer lacp wrote it (version ${version}, this lacp reads up to ${VERSION})`
          )
          return Option.none<Stored>()
        }
        // A second session can name this conversation. Its index, not whichever
        // session file finished loading last, decides the listed alias.
        records.set(sessionId, stored)
        const conversation = stored.value.conversationId
        if (conversation !== undefined && conversation !== sessionId) loadedAliases.set(conversation, sessionId)
        return stored
      })

      /** Writes a record's files. False if the record is a newer lacp's, which is left alone. */
      const write = Effect.fnUntraced(function*(record: Stored) {
        const { conversationId, sessionId } = record
        if (!safe(sessionId)) return true
        if (newer.has(sessionId)) return false
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* writeAtomically(fileOf("session", sessionId), yield* encodeStored(record))
        // A session opened on its conversation's own id needs no index entry.
        if (conversationId === undefined || conversationId === sessionId || !safe(conversationId)) return true
        yield* writeAtomically(
          fileOf("conversation", conversationId),
          yield* encodeIndex({ sessionId, conversationId })
        )
        return true
      })

      const save = (record: Stored) =>
        write(record).pipe(
          Effect.flatMap((written) =>
            written ? Effect.void : Effect.logWarning(
              `Not saving the record of session ${record.sessionId}: a newer lacp wrote the one on disk ` +
                `(what changed holds until this process ends)`
            )
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              `Could not save the record of session ${record.sessionId}` +
                (record.conversationId === undefined ? "" : `, Letta conversation ${record.conversationId},`) +
                ` (it will not resume under its id): ${error.message}`
            )
          )
        )

      /** Drops the index entry of a conversation, if it is this session's. */
      const unindex = Effect.fnUntraced(function*(sessionId: string, conversationId: string) {
        if (loadedAliases.get(conversationId) === sessionId) loadedAliases.delete(conversationId)
        if (conversationId === sessionId || !safe(conversationId)) {
          if (sessions.get(conversationId) === sessionId) sessions.delete(conversationId)
          return
        }
        const file = fileOf("conversation", conversationId)
        const entry = yield* readFile(file, decodeIndex)
        if (Option.isSome(entry) && entry.value.sessionId === sessionId) yield* removeFile(file)
        if (sessions.get(conversationId) === sessionId) sessions.delete(conversationId)
      })

      const upsert = Effect.fn("SessionIds.upsert")(function*(sessionId: string, fields: SessionRecordFields = {}) {
        const before = Option.getOrUndefined(yield* load(sessionId))
        const record: Stored = { ...before, ...fields, version: VERSION, sessionId }
        if (before?.conversationId !== undefined && before.conversationId !== record.conversationId) {
          yield* unindex(sessionId, before.conversationId)
        }
        remember(record)
        yield* save(record)
        return record
      }, Semaphore.withPermits(changes, 1))

      const remove = Effect.fn("SessionIds.remove")(function*(sessionId: string) {
        const before = Option.getOrUndefined(yield* load(sessionId))
        records.set(sessionId, Option.none())
        if (before?.conversationId !== undefined) yield* unindex(sessionId, before.conversationId)
        if (!safe(sessionId)) return
        yield* removeFile(fileOf("session", sessionId))
        newer.delete(sessionId)
      }, Semaphore.withPermits(changes, 1))

      const indexed = (conversationId: string) =>
        sessions.has(conversationId)
          ? Effect.succeed(Option.fromUndefinedOr(sessions.get(conversationId)))
          : safe(conversationId)
          ? readFile(fileOf("conversation", conversationId), decodeIndex).pipe(
            Effect.map(Option.filter((entry) => entry.conversationId === conversationId)),
            Effect.map(Option.map((entry) => entry.sessionId))
          )
          : Effect.succeed(Option.none<string>())

      const conversationOf = (sessionId: string) =>
        load(sessionId).pipe(Effect.map(Option.flatMap((record) => Option.fromUndefinedOr(record.conversationId))))

      /** An index entry counts only while the session's record still names the conversation. */
      const sessionOf = Effect.fnUntraced(function*(conversationId: string) {
        const sessionId = yield* indexed(conversationId)
        if (Option.isSome(sessionId)) yield* load(sessionId.value)
        // A write may have superseded either disk read. Validate against the
        // current record before caching a reverse lookup.
        const names = (id: string | undefined): id is string =>
          id !== undefined &&
          Option.exists(records.get(id) ?? Option.none(), (r) => r.conversationId === conversationId)
        const indexedId = sessions.get(conversationId) ?? Option.getOrUndefined(sessionId)
        if (names(indexedId)) {
          sessions.set(conversationId, indexedId)
          return Option.some(indexedId)
        }
        const alias = loadedAliases.get(conversationId)
        return names(alias) ? Option.some(alias) : Option.none<string>()
      })

      const listing = Effect.fn("SessionIds.listing")(function*(conversationId: string) {
        // The tombstone always lives under the conversation's own id.
        // Share this read with the roots lookup, including a cold miss.
        if (dropped.has(conversationId)) return Option.none<SessionRecord>()
        const own = yield* load(conversationId)
        if (Option.exists(own, (record) => record.deletedAt !== undefined)) return Option.none<SessionRecord>()
        const resolved = yield* sessionOf(conversationId)
        const latest = records.get(conversationId) ?? own
        if (dropped.has(conversationId) || Option.exists(latest, (record) => record.deletedAt !== undefined)) {
          return Option.none<SessionRecord>()
        }
        const alias = sessions.get(conversationId) ?? Option.getOrUndefined(resolved)
        if (alias !== undefined) {
          const record = records.get(alias)
          if (record !== undefined && Option.exists(record, (r) => r.conversationId === conversationId)) return record
        }
        return Option.some<SessionRecord>(Option.getOrElse(latest, () => ({ sessionId: conversationId })))
      })

      const isProvisional = (sessionId: string) => Str.startsWith(sessionId, PREFIX)

      /** The conversation a session id stands for: the one its record names, else itself unless lacp issued it. */
      const conversationBehind = (sessionId: string) =>
        conversationOf(sessionId).pipe(
          Effect.map(Option.orElse(() => isProvisional(sessionId) ? Option.none<string>() : Option.some(sessionId)))
        )

      const marked = (conversationId: string) =>
        dropped.has(conversationId)
          ? Effect.succeed(true)
          : load(conversationId).pipe(Effect.map(Option.exists((record) => record.deletedAt !== undefined)))

      const forgotten = Effect.fnUntraced(function*(sessionId: string) {
        if (dropped.has(sessionId)) return true
        const conversationId = yield* conversationBehind(sessionId)
        return Option.isSome(conversationId) && (yield* marked(conversationId.value))
      })

      const forget = Effect.fn("SessionIds.forget")(function*(
        sessionId: string,
        known: Option.Option<string> = Option.none()
      ) {
        const refuse = (reason: string) =>
          new SessionNotDeleted({ sessionId, message: `Could not delete session ${sessionId}: ${reason}` })
        const newerRecord = (id: string) =>
          refuse(`a newer lacp wrote the record of ${id}, and this lacp does not change it`)
        const own = yield* load(sessionId)
        // Without its record, this lacp cannot tell which conversation the session has.
        if (newer.has(sessionId)) return yield* newerRecord(sessionId)
        const conversationId = Option.isSome(known) ? known : yield* conversationBehind(sessionId)
        if (Option.isNone(conversationId)) {
          // Never prompted: there is no conversation to hide, and nothing a later process could show.
          dropped.add(sessionId)
          records.set(sessionId, Option.none())
          if (Option.isSome(own) && safe(sessionId)) yield* removeFile(fileOf("session", sessionId))
          return conversationId
        }
        const id = conversationId.value
        // Not an id Letta or lacp issues: there is no such conversation, and no file can be named after it.
        if (!safe(id)) {
          dropped.add(id)
          return conversationId
        }
        const before = Option.getOrUndefined(yield* load(id))
        if (newer.has(id)) return yield* newerRecord(id)
        if (before?.deletedAt !== undefined) return conversationId
        const deletedAt = DateTime.formatIso(yield* DateTime.now)
        // The keyed prompts go with the session: nothing can be sent to it again (see `promptIds`).
        const record: Stored = {
          ...(before === undefined ? {} : withoutPrompts(before)),
          version: VERSION,
          sessionId: id,
          deletedAt
        }
        // Saved first, remembered second: a marker that is not on disk is not a marker at all.
        yield* write(record).pipe(Effect.mapError((error) => refuse(error.message)))
        remember(record)
        // Best effort from here: the session is forgotten already.
        if (id !== sessionId && Option.isSome(own) && own.value.promptIds !== undefined) {
          const kept = withoutPrompts(own.value)
          remember(kept)
          yield* save(kept)
        }
        return conversationId
      }, Semaphore.withPermits(changes, 1))

      return SessionIds.of({
        make: crypto.uuidV4().pipe(Effect.map((uuid) => `${PREFIX}${uuid}`)),
        isProvisional,
        conversationOf,
        sessionOf,
        listing,
        record: (sessionId, conversationId) => Effect.asVoid(upsert(sessionId, { conversationId })),
        read: load,
        upsert,
        remove,
        forget,
        forgotten
      })
    })
  )
}
