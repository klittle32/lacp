/**
 * The agent core: ACP sessions backed by Letta Code App Server runtimes.
 *
 * Each ACP session is one Letta conversation, attached to the App Server as a
 * runtime; a new session gets its conversation with its first prompt (see
 * {@link SessionIds} for the ids of such sessions). The core is
 * protocol-version neutral: it emits {@link SessionEvent}s and permission
 * requests through {@link AcpClient}, and exposes turn completion as an effect
 * that the v1 surface awaits and the v2 surface reports via `state_update`.
 *
 * This module owns the service, its sessions, their runtimes and the public
 * operations. The session record is `Session.ts`; the handling of a runtime's
 * frames and the end of a turn are `Frames.ts`; starting a runtime is `Runtime.ts`.
 */
import {
  Array as Arr,
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Equal,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  pipe,
  Predicate,
  RcMap,
  Result,
  Scope,
  Semaphore,
  String as Str
} from "effect"
import { Digest } from "effect/crypto/Digest"
import { SecureRandom } from "effect/crypto/SecureRandom"
import type { ContentBlock } from "../acp/Content.ts"
import * as Content from "../acp/Content.ts"
import { LacpConfig } from "../Config.ts"
import * as ClientProfile from "../domain/ClientProfile.ts"
import type { Command, ConfigOption, SessionEvent } from "../domain/Events.ts"
import { Host } from "../Host.ts"
import { afterResponse } from "../jsonrpc/Peer.ts"
import { LettaAppServer, type LettaConnection } from "../letta/AppServer.ts"
import * as Commands from "../letta/Commands.ts"
import * as Dropped from "../letta/Dropped.ts"
import * as History from "../letta/History.ts"
import {
  AbortMessageResponse,
  ConversationForkResponse,
  ConversationListResponse,
  ConversationRetrieveResponse,
  ExecuteCommandResponse,
  GetCwdMapResponse,
  InputAccepted,
  type PermissionMode
} from "../letta/Protocol.ts"
import * as Questions from "../letta/Questions.ts"
import * as Translator from "../letta/Translator.ts"
import * as Bridge from "../mcp/Bridge.ts"
import type { McpServerConfig } from "../mcp/Config.ts"
import { AGENT_NAME, AGENT_TITLE, VERSION } from "../Version.ts"
import { AgentResolver } from "./AgentResolver.ts"
import { AcpClient } from "./Client.ts"
import {
  type AgentError,
  AgentUnavailable,
  PromptCancelled,
  PromptRejected,
  SessionNotFound,
  unavailable,
  UnsupportedContent
} from "./Errors.ts"
import {
  closeCompaction,
  completeTurn,
  consume,
  type Deps,
  HISTORY_ROW,
  logTurn,
  noteStarted,
  noteUnrecognized,
  onTurnFinished,
  openCompaction,
  setForeground,
  watch,
  withdrawQuestions
} from "./Frames.ts"
import { plainText, slashCommand, supported, type SupportedBlock, toLettaContent, withReminder } from "./Prompt.ts"
import * as PromptKeys from "./PromptKeys.ts"
import { type StartedRuntime, startRuntime } from "./Runtime.ts"
import { type Attachment, makeSession, type Session, targetOf, translatorContext } from "./Session.ts"
import { SessionIds } from "./SessionIds.ts"
import { configOptions, DEFAULT_PERMISSION_MODE, initialSettings, type SessionSettings, Settings } from "./Settings.ts"
import type { TurnResult } from "./Turn.ts"
import * as Turn from "./Turn.ts"
import * as TurnTrace from "./TurnTrace.ts"
import * as Workspace from "./Workspace.ts"

// ---------------------------------------------------------------------------
// Public model
// ---------------------------------------------------------------------------

/**
 * How many pages of history ({@link History.PAGE_SIZE} messages each) a replay
 * emits at most: the conversation's latest 1,000 messages.
 */
export const REPLAY_PAGE_CAP = 10

/** How many conversations `session/list` asks Letta for at a time: the next fewer after an answer Letta dropped. */
const LIST_LIMITS = [50, 5, 1] as const

/** What a history replay covered. */
export interface ReplayResult {
  /**
   * The replay reached the start of the conversation: the client was sent
   * all of it. False when older messages were left out at {@link REPLAY_PAGE_CAP},
   * and when Letta did not return some message (see `History.read`).
   */
  readonly complete: boolean
}

/** A session with nothing to replay was replayed whole. */
const NOTHING_TO_REPLAY: ReplayResult = { complete: true }

/** What a client is told, after the end of a replay, when the replay stopped at {@link REPLAY_PAGE_CAP}. */
const REPLAY_GAP = {
  severity: "warning",
  title: "Older messages are not shown",
  description: `This conversation is longer than its replay: only its latest ${
    REPLAY_PAGE_CAP * History.PAGE_SIZE
  } messages were sent.`
} as const

/**
 * What a client is told when the whole history Letta returns begins at a
 * compaction's summary: Letta's local backend returns only what is still in
 * the agent's context, so the messages before are not there to replay. A
 * history that holds its summaries among the messages (Letta Cloud) is
 * complete, and nothing is said of it.
 */
const REPLAY_SUMMARIZED = {
  severity: "info",
  title: "Earlier messages are not shown",
  description: "Letta Code summarized the earlier messages of this conversation to make room in its context, " +
    "and its history begins at that summary."
} as const

/** Why Letta returns no row for a stored message, as far as lacp can tell. */
const UNREADABLE_BECAUSE =
  `most likely because it is larger than the ${Dropped.FRAME_LIMIT} Letta Code sends at a time (a large image, for example)`

/** `count` messages, in words, with `one` for a single one. */
const messages = (count: number, one: string) => count === 1 ? `${one} message` : `${count} messages`

/** What a client is told at a place in a replay where `count` messages in a row are missing. */
const replayUnreadableHere = (count: number) => ({
  title: count === 1 ? "A message could not be loaded" : `${count} messages could not be loaded`,
  description: `Letta Code did not return ${messages(count, "a")} here, ${UNREADABLE_BECAUSE}.`
})

/** What a client is told where a replay begins at a message Letta did not return and could not be read past. */
const REPLAY_BLOCKED_HERE = {
  title: "Older messages could not be loaded",
  description:
    `Letta Code did not return a message here, ${UNREADABLE_BECAUSE}, and gave no way to read the messages before it.`
} as const

/** What a client is told, after the end of a replay, when Letta did not return `count` of its messages. */
const replayUnreadable = (count: number, blocked: boolean, capped: boolean) => ({
  severity: "warning" as const,
  title: "Some messages are not shown",
  description: Arr.join([
    `Letta Code did not return ${messages(count, "one")} of this conversation, ${UNREADABLE_BECAUSE}.`,
    ...(blocked ? ["The messages before the oldest of them could not be read either."] : []),
    ...(capped ? [REPLAY_GAP.description] : [])
  ], " ")
})

/** What a replay is known to have left out. */
type ReplayGap = NonNullable<Extract<SessionEvent, { readonly _tag: "ReplayComplete" }>["gap"]>

/** The chunk events that rebuild a message from its beginning, and what each rebuilds. */
const CHUNK_KIND = { UserMessageChunk: "user", AgentMessageChunk: "agent", AgentThoughtChunk: "thought" } as const

/**
 * Puts a {@link SessionEvent} `MessageReset` before the first chunk of each
 * replayed message or thought, so a client that already holds the message
 * ends with it once.
 *
 * ACP v2 asks for exactly this when a replay rebuilds an entity from chunks.
 * Replaying each message as one whole upsert instead was considered and not
 * done: a history row is not a whole message (Letta can store one message id
 * over several rows, with tool calls between them), so an upsert per row would
 * erase the rows before it, and one upsert per id would mean reading and
 * regrouping the whole history before sending any of it. The chunks are also
 * what a v1 `session/load` replays, so both versions keep one translation of
 * history, and v1 drops the reset.
 */
const emptyingFirst = () => {
  const started = new Set<string>()
  return (event: SessionEvent): ReadonlyArray<SessionEvent> => {
    if (
      event._tag !== "UserMessageChunk" && event._tag !== "AgentMessageChunk" && event._tag !== "AgentThoughtChunk"
    ) return [event]
    const kind = CHUNK_KIND[event._tag]
    // A thought and the message it led to can share Letta's id.
    const key = `${kind}:${event.messageId}`
    if (started.has(key)) return [event]
    started.add(key)
    return [{ _tag: "MessageReset", kind, messageId: event.messageId }, event]
  }
}

export interface SessionSetup {
  readonly sessionId: string
  readonly configOptions: ReadonlyArray<ConfigOption>
  readonly commands: ReadonlyArray<Command>
  /** The replay the session was loaded with; none when it was opened without one. */
  readonly history: Option.Option<ReplayResult>
}

export type { TurnResult } from "./Turn.ts"

export interface PromptHandle {
  /** The id of the inserted user message. */
  readonly messageId: string
  /** Completes when the turn ends (never fails). */
  readonly completion: Effect.Effect<TurnResult>
  /**
   * Cancels the prompt's turn, if it is still the session's turn: what the
   * withdrawal of the prompt's own request comes to once Letta has the
   * prompt. Prompts held behind the turn are kept, since they are other requests.
   */
  readonly cancel: Effect.Effect<void>
}

export interface SessionSummary {
  readonly sessionId: string
  readonly cwd: string
  readonly title: Option.Option<string>
  readonly updatedAt: Option.Option<string>
  /** The additional workspace roots the session was last opened with. */
  readonly additionalDirectories: ReadonlyArray<string>
}

/**
 * Where a session works: its directory, and its additional workspace roots
 * as `Workspace.fromWire` returns them (none for a client that sends none).
 * The roots tell the agent and the client's MCP servers what the workspace
 * is. They grant nothing: Letta approves tool calls as it did without them.
 */
export interface SessionPlace {
  readonly cwd: string
  readonly roots: ReadonlyArray<string>
  readonly mcpServers: ReadonlyArray<McpServerConfig>
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class Agent extends Context.Service<Agent, {
  /** Starts Letta Code in the background. */
  readonly warmup: Effect.Effect<void>
  newSession(input: SessionPlace): Effect.Effect<SessionSetup, AgentError>
  /**
   * Attaches to an existing conversation. With `replay`, its history is
   * emitted first, the session's live events are held until it is out, and
   * the setup's `history` says whether that was all of it.
   *
   * The roots are the session's whole list from now on, whatever it was
   * opened with before: the agent is told of the change with its next prompt.
   */
  loadSession(
    input: SessionPlace & { readonly sessionId: string; readonly replay: boolean }
  ): Effect.Effect<SessionSetup, AgentError>
  listSessions(input: {
    readonly cwd: Option.Option<string>
    readonly cursor: Option.Option<string>
  }): Effect.Effect<
    { readonly sessions: ReadonlyArray<SessionSummary>; readonly nextCursor: Option.Option<string> },
    AgentError
  >
  /**
   * Inserts a prompt. Resolves once Letta accepted it; `completion` resolves when the turn ends.
   *
   * Interrupting it withdraws the prompt while that is still possible: while
   * it waits for the session, for the turn before it, or for its conversation.
   * From the moment the prompt is sent to Letta it is not interruptible, and
   * returns the handle of the turn Letta took. A caller that can be
   * interrupted (`$/cancel_request`) therefore runs it uninterruptibly, and
   * applies an interrupt that arrived meanwhile with the handle's `cancel`.
   * A caller that does not still leaves the turn owned: it ends as usual.
   *
   * With an idempotency `key`, a prompt is inserted once per session and key:
   * a later attempt with the same key gets the first one's answer, and no
   * second turn runs (see `PromptKeys.ts`). An attempt that fails leaves its
   * key unused.
   */
  prompt(
    sessionId: string,
    prompt: ReadonlyArray<ContentBlock>,
    key?: Option.Option<string>
  ): Effect.Effect<PromptHandle, AgentError>
  /**
   * Cancels the session's turn. `held` says what becomes of the prompts that
   * arrived before the cancel and are not inserted yet (they wait for the
   * turn, or for the session's conversation): `"reject"` fails each with
   * {@link PromptCancelled}, `"keep"` lets them run once the turn has ended.
   * A prompt that arrives after the cancel runs either way.
   */
  cancel(sessionId: string, held: "keep" | "reject"): Effect.Effect<void>
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string
  ): Effect.Effect<ReadonlyArray<ConfigOption>, AgentError>
  closeSession(sessionId: string): Effect.Effect<void>
  /**
   * Forgets a session (`session/delete`): closes it as `closeSession` does,
   * then records that it is forgotten, so it is not listed and its ids do not
   * open again, in this process or a later one. The Letta conversation is not
   * touched. A session that is unknown or already forgotten succeeds. Fails
   * only when the session could not be recorded as forgotten, and then it is
   * not: closed, but still listed and still there to open.
   */
  deleteSession(sessionId: string): Effect.Effect<void, AgentError>
  /**
   * Forks a session at its head (`session/fork`): a new session, with an id
   * of its own, on a copy Letta makes of the source's conversation. The child
   * is open and takes prompts when this returns; none of the copied history
   * is emitted, a client replays it with `loadSession`. The source is not
   * changed and need not be open. An unknown or forgotten source fails with
   * {@link SessionNotFound}.
   *
   * The child is on the source's agent, so the two share its memory. It takes
   * nothing of the source's work in progress: a turn, an approval or a
   * question the source waits on stays the source's. Its roots are the
   * request's, not the source's.
   */
  forkSession(input: SessionPlace & { readonly sessionId: string }): Effect.Effect<SessionSetup, AgentError>
  /**
   * The foreground state of a session, for v2 `session/resume` snapshots. It
   * waits its turn at the session's gate to the client, so it is the state
   * the client has been told: events held for a replay are out first.
   */
  snapshot(sessionId: string): Effect.Effect<void>
  foreground(sessionId: string): Effect.Effect<"idle" | "running" | "requires_action">
}>()("lacp/agent/Agent") {
  static readonly layer = Layer.effect(
    Agent,
    Effect.gen(function*() {
      const config = yield* LacpConfig
      const host = yield* Host
      const appServer = yield* LettaAppServer
      const settings = yield* Settings
      const client = yield* AcpClient
      const crypto = yield* SecureRandom
      const digest = yield* Digest
      const sessionIds = yield* SessionIds
      const agents = yield* AgentResolver
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const bridges = yield* Bridge.McpBridges
      const layerScope = yield* Effect.scope
      const sessions = new Map<string, Session>()
      /** One open or close at a time per session id; a lock lasts only while it is in use. */
      const sessionLocks = yield* RcMap.make({ lookup: (_sessionId: string) => Semaphore.make(1) })
      const withSessionLock = (sessionId: string) => <A, E>(effect: Effect.Effect<A, E>) =>
        RcMap.get(sessionLocks, sessionId).pipe(
          Effect.flatMap((lock) => Semaphore.withPermits(lock, 1)(effect)),
          Effect.scoped
        )
      /**
       * Runs `effect` holding the session's gate to the client (see
       * `Session.live`), so it waits while the session's history is replayed.
       * A session that is not open has no gate.
       */
      const whenLive = (sessionId: string) => <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.suspend(() => {
          const session = sessions.get(sessionId)
          return session === undefined ? effect : Semaphore.withPermits(session.live, 1)(effect)
        })
      /**
       * The client as the sessions see it. An event waits for the session's
       * gate and is sent holding it. A permission request waits for the gate
       * and is sent once it is free, without holding it while the client decides.
       */
      const live = AcpClient.of({
        ...client,
        emit: (sessionId, event) => whenLive(sessionId)(client.emit(sessionId, event)),
        requestPermission: (sessionId, request) =>
          whenLive(sessionId)(Effect.void).pipe(Effect.andThen(client.requestPermission(sessionId, request))),
        askQuestions: (sessionId, request) =>
          whenLive(sessionId)(Effect.void).pipe(Effect.andThen(client.askQuestions(sessionId, request)))
      })
      const uuid = crypto.uuidV4()

      /** What the frame handlers (Frames.ts) need from here. */
      const deps: Deps = {
        config,
        client: live,
        uuid,
        asksQuestions: Effect.map(client.profile, Option.exists(ClientProfile.presentsForms))
      }

      const connection = appServer.connection.pipe(Effect.mapError(unavailable))

      /**
       * The session, once any open or close of its id has finished: a session
       * still opening has no runtime yet, so a prompt would give it a new
       * conversation instead of its own.
       */
      const getSession = (sessionId: string) =>
        withSessionLock(sessionId)(Effect.suspend(() => {
          const session = sessions.get(sessionId)
          return session === undefined ? Effect.fail(new SessionNotFound({ sessionId })) : Effect.succeed(session)
        }))

      const emit = (session: Session, event: SessionEvent) => live.emit(session.id, event)

      // --- runtimes ---------------------------------------------------------

      /** Makes a started runtime the session's attachment (closing the previous one) and starts routing its frames. */
      const attach = Effect.fnUntraced(function*(
        session: Session,
        started: StartedRuntime,
        conn: LettaConnection
      ) {
        if (Option.isSome(session.attachment)) yield* Scope.close(session.attachment.value.scope, Exit.void)
        const attachment: Attachment = {
          generation: conn.generation,
          scope: started.scope,
          connection: conn,
          runtime: started.runtime
        }
        session.attachment = Option.some(attachment)
        yield* consume(deps, session, attachment, started.subscription).pipe(
          Effect.annotateLogs("session", session.id),
          Effect.forkIn(started.scope)
        )
        yield* watch(deps, session, attachment).pipe(Effect.forkIn(started.scope))
        return attachment
      })

      /** Returns a live attachment to the session's conversation, re-attaching after an App Server restart. */
      const ensureAttached = Effect.fnUntraced(function*(session: Session, current: Attachment) {
        const conn = yield* connection
        if (current.generation === conn.generation) return current
        yield* Effect.logInfo(`Re-attaching session ${session.id} to the restarted Letta Code App Server`)
        const started = yield* startRuntime(conn, session.scope, {
          agentId: session.agentId,
          conversationId: Option.some(current.runtime.conversation_id),
          cwd: session.cwd,
          tools: yield* session.mcp.tools,
          mode: config.permissionMode
        })
        const attachment = yield* attach(session, started, conn)
        if (Option.isSome(session.settings.mode) && Option.isNone(config.permissionMode)) {
          yield* conn.send({
            type: "change_device_state",
            runtime: started.runtime,
            payload: { mode: session.settings.mode.value }
          }).pipe(Effect.ignore)
        }
        return attachment
      })

      // --- opening sessions -------------------------------------------------

      /**
       * Opens a session in a new scope: Letta and the client's MCP servers
       * (rooted at the session's directory) connect concurrently, then `open`
       * builds the session. If opening fails, the session is forgotten and its
       * scope closed again.
       */
      const inSessionScope = <A, E>(
        input: SessionPlace & { readonly sessionId: string },
        open: (scope: Scope.Closeable, conn: LettaConnection, mcp: Bridge.McpBridge) => Effect.Effect<A, E>
      ) =>
        Scope.fork(layerScope).pipe(Effect.flatMap((scope) =>
          Effect.all([
            connection,
            bridges.connectAll(input.mcpServers, {
              // The session's roots are the servers' roots too, after its directory.
              roots: Arr.dedupe([input.cwd, ...input.roots]),
              clientInfo: { name: AGENT_NAME, title: AGENT_TITLE, version: VERSION }
            }).pipe(Scope.provide(scope))
          ], { concurrency: "unbounded" }).pipe(
            // Replay can publish v1 tool state before opening completes. Every scope exit must release it.
            Effect.tap(() => Scope.addFinalizer(scope, client.release(input.sessionId))),
            Effect.flatMap(([conn, mcp]) => open(scope, conn, mcp)),
            // `open` may have registered the session already; a closed one must not be found again.
            Effect.onError(() =>
              Effect.sync(() => sessions.delete(input.sessionId)).pipe(
                Effect.andThen(Scope.close(scope, Exit.void))
              )
            )
          )
        ))

      /** Waits briefly for the runtime's first device status (mode and commands). */
      const settle = Effect.fnUntraced(function*(session: Session, attachment: Attachment) {
        const seen = yield* Deferred.await(session.deviceStatus).pipe(Effect.timeoutOption("5 seconds"))
        if (Option.isNone(seen) && Option.isNone(session.settings.mode)) {
          // Letta did not say: make the runtime match the mode the client is shown.
          session.settings.mode = Option.some(DEFAULT_PERMISSION_MODE)
          yield* attachment.connection.send({
            type: "change_device_state",
            runtime: attachment.runtime,
            payload: { mode: DEFAULT_PERMISSION_MODE }
          }).pipe(Effect.ignore)
        }
      })

      /**
       * The session's setup for the client, which then has its commands and
       * config options. The commands and any unavailable MCP servers follow as
       * updates, right after the response.
       */
      const publish = Effect.fnUntraced(function*(session: Session, history: Option.Option<ReplayResult>) {
        yield* afterResponse(
          Effect.gen(function*() {
            if (session.commands.length > 0) {
              yield* emit(session, { _tag: "AvailableCommands", commands: session.commands })
            }
            for (const failure of session.mcp.failures) {
              yield* emit(session, {
                _tag: "Notice",
                severity: "warning",
                title: `MCP server "${failure.server}" is unavailable`,
                description: failure.message
              })
            }
          }).pipe(Effect.forkIn(session.scope), Effect.asVoid)
        )
        session.announced = true
        return {
          sessionId: session.id,
          configOptions: configOptions(session.settings),
          commands: session.commands,
          history
        } satisfies SessionSetup
      })

      /**
       * Ends a replay for the client: the `ReplayComplete` marker and, with
       * it, what the replay is known to have left out. The caller holds the
       * session's gate, so nothing live comes between the history and this.
       */
      const endReplay = (session: Session, result: ReplayResult, gap: Option.Option<ReplayGap> = Option.none()) =>
        client.emit(session.id, { _tag: "ReplayComplete", gap: Option.getOrUndefined(gap) }).pipe(
          Effect.as(result)
        )

      /** The replay of a session that has no conversation: no history, and its end. */
      const replayNothing = (session: Session) =>
        Semaphore.withPermits(session.live, 1)(endReplay(session, NOTHING_TO_REPLAY))

      /**
       * Emits the conversation's history, oldest first: its latest
       * {@link REPLAY_PAGE_CAP} pages, each message emptied before its chunks
       * (see {@link emptyingFirst}), then the end of the replay, and whether
       * that was all of the conversation.
       *
       * A message Letta did not return (see `History.read`) is left out, the
       * rest is replayed around it, and the replay says so: at its place for
       * a client without an end-of-replay marker, and in the marker's gap.
       *
       * A prompt Letta stored twice is replayed once (see
       * `Translator.history`), and the session keeps the ids of the prompts
       * it replayed, so that Letta's echo of one it runs again is not sent
       * after them (`Session.replayedPrompts`).
       *
       * A stored summary row is replayed as the compaction it records, at its
       * place among the messages. That is history like the rest: it is sent
       * here, under the gate, not by `Frames.onCompaction`, whose rule (a
       * compaction only inside a turn) is for live ones, and it leaves the
       * session's compaction in progress alone. A row lacp does not know is
       * logged like an unrecognized live delta.
       *
       * The replay holds the session's gate to the client from before it asks
       * Letta until the marker is out, so the session's live events,
       * whichever fiber sends them, wait and then follow the marker in the
       * order they were sent. A permission request waits the same way; one the
       * client already has stays open and can be answered meanwhile. The gate
       * opens however the replay ends, so after a failed or interrupted replay
       * no more history and no marker are sent, and the held events go out.
       */
      const replay = (session: Session, conn: LettaConnection, conversationId: string) =>
        Semaphore.withPermits(session.live, 1)(Effect.gen(function*() {
          const read = yield* History.read(conn, conversationId, {
            rows: REPLAY_PAGE_CAP * History.PAGE_SIZE,
            grace: Dropped.graceOf(conn, config.droppedAnswerGrace)
          }).pipe(Effect.mapError(unavailable))
          const entries = Arr.reverse(read.entries)
          const unreadable = Arr.reduce(entries, 0, (n, entry) => entry._tag === "Unreadable" ? n + 1 : n)
          const reachedStart = !read.more && !read.blocked
          const complete = reachedStart && unreadable === 0
          const history = Translator.make(translatorContext(path, session.cwd, session.settings, session.mcp))
          // Straight to the client: this fiber holds the gate.
          const emptied = emptyingFirst()
          const send = (events: ReadonlyArray<SessionEvent>) =>
            Effect.forEach(Arr.flatMap(events, emptied), (event) => client.emit(session.id, event), { discard: true })
          // Told apart by the rows, not the backend: only a history read from its start can begin at a summary.
          const summarized = reachedStart && pipe(
            Arr.head(entries),
            Option.exists((oldest) => oldest._tag === "Row" && Translator.isSummaryRow(oldest.row))
          )
          if (summarized) yield* send([{ _tag: "ReplayBeginsSummarized", ...REPLAY_SUMMARIZED }])
          // The missing messages next to each other are one place.
          let missing = 0
          for (const [index, entry] of entries.entries()) {
            if (entry._tag === "Unreadable") {
              missing += 1
              if (entries[index + 1]?._tag === "Unreadable") continue
              yield* send([{
                _tag: "ReplayLeavesOut",
                ...(read.blocked && index + 1 === missing ? REPLAY_BLOCKED_HERE : replayUnreadableHere(missing))
              }])
              missing = 0
              continue
            }
            const events = history.history(entry.row)
            const dropped = events.length === 0 ? Translator.unrecognizedRow(entry.row) : Option.none()
            if (Option.isSome(dropped)) {
              yield* noteUnrecognized(session, HISTORY_ROW, {
                type: dropped.value.messageType,
                known: dropped.value.known,
                keys: dropped.value.keys
              })
            }
            for (const event of events) {
              if (event._tag === "UserMessageChunk") session.replayedPrompts.add(event.messageId)
            }
            yield* send(events)
          }
          // A call without a stored result is over, unless the turn the session is running has it.
          yield* send(history.finishReplay(session.translator.isOpen))
          const gap: Option.Option<ReplayGap> = unreadable > 0
            ? Option.some(replayUnreadable(unreadable, read.blocked, read.more))
            : read.blocked
            ? Option.some<ReplayGap>({
              severity: "warning",
              title: "Older messages could not be loaded",
              description: "Letta Code did not provide a way to continue to older messages."
            })
            : read.more
            ? Option.some(REPLAY_GAP)
            : summarized
            ? Option.some(REPLAY_SUMMARIZED)
            : Option.none()
          return yield* endReplay(session, { complete }, gap)
        }))

      /**
       * Opens a session that has no Letta conversation yet, without touching
       * Letta beyond reading the agent and its models: the conversation is
       * created by the first prompt. It takes an agent that exists.
       */
      const openPending = (input: SessionPlace & { readonly sessionId: string }) =>
        inSessionScope(input, (scope, conn, mcp) =>
          Effect.gen(function*() {
            const [{ agentId, agent }, models] = yield* Effect.all([
              agents.resolve(conn, input.cwd),
              settings.catalog(conn)
            ], { concurrency: "unbounded" })
            const session = yield* makeSession({
              id: input.sessionId,
              agentId,
              cwd: input.cwd,
              roots: input.roots,
              // No conversation yet, so nothing was told to one.
              toldRoots: Option.none(),
              scope,
              mcp,
              mcpServers: input.mcpServers,
              settings: initialSettings(
                { agent },
                models,
                Option.orElse(config.permissionMode, () => Option.some(DEFAULT_PERMISSION_MODE))
              ),
              commands: Commands.builtins,
              path
            })
            sessions.set(session.id, session)
            yield* settings.preferConfiguredModel(session.settings)
            return session
          }))

      /**
       * Runs `pending` while the session has no conversation yet, or `attached`
       * with a live attachment to it, under the session's setup lock: creating
       * the conversation and changing its settings never interleave.
       */
      const withConversation = <A, E>(session: Session, on: {
        readonly pending: Effect.Effect<A, E>
        readonly attached: (attachment: Attachment) => Effect.Effect<A, E>
      }) =>
        Semaphore.withPermits(session.setupLock, 1)(Effect.suspend(() =>
          Option.match(session.attachment, {
            onNone: () => on.pending,
            onSome: (current) => ensureAttached(session, current).pipe(Effect.flatMap(on.attached))
          })
        ))

      /**
       * Returns a live attachment to the session's conversation, creating the
       * conversation on first use.
       */
      const materialize = (session: Session) =>
        withConversation(session, { pending: createConversation(session), attached: Effect.succeed })

      /** Records that a session now has a conversation, with the roots `session/list` reports for it. */
      const recordConversation = (session: Session, conversationId: string) =>
        sessionIds.upsert(session.id, {
          conversationId,
          ...(session.roots.length > 0 ? { additionalDirectories: session.roots } : {})
        })

      /** The roots a session's record says its conversation was told, if it was told any. */
      const recordedTold = (sessionId: string) =>
        sessionIds.read(sessionId).pipe(
          Effect.map(Option.flatMap((record) => Option.fromUndefinedOr(record.toldDirectories)))
        )

      /**
       * Keeps the record of a session that has a conversation in step with the
       * roots it is open with. A session that never had roots gets no record for it.
       */
      const recordRoots = Effect.fnUntraced(function*(session: Session) {
        const before = Option.match(yield* sessionIds.read(session.id), {
          onNone: (): ReadonlyArray<string> => [],
          onSome: (record) => record.additionalDirectories ?? []
        })
        if (!Equal.equals(before, session.roots)) {
          yield* sessionIds.upsert(session.id, { additionalDirectories: session.roots })
        }
      })

      /** Creates a pending session's conversation and applies the model, effort and mode chosen meanwhile. */
      const createConversation = Effect.fnUntraced(function*(session: Session) {
        // Under the setup lock: a session closed by now gets no conversation, and `deleteSession`,
        // which waits for this lock, knows of every conversation the session was given.
        if (session.closed) return yield* new PromptCancelled({ sessionId: session.id })
        const before = configOptions(session.settings)
        const conn = yield* connection
        const agentId = session.agentId
        const started = yield* startRuntime(conn, session.scope, {
          agentId,
          conversationId: Option.none(),
          cwd: session.cwd,
          tools: yield* session.mcp.tools,
          mode: session.settings.mode
        })
        const conversationId = started.runtime.conversation_id
        const attachment = yield* attach(session, started, conn)
        if (session.closed) {
          // Closed while Letta created the conversation. It exists, so the session keeps it
          // (a delete then forgets it), and nothing more is set up for a session that is gone.
          yield* recordConversation(session, conversationId)
          return yield* new PromptCancelled({ sessionId: session.id })
        }
        yield* settings.realize(
          session.settings,
          targetOf(attachment),
          initialSettings(started.response, session.settings.models, session.settings.mode)
        )
        yield* settle(session, attachment)
        yield* recordConversation(session, conversationId)
        yield* Effect.logInfo(`Session ${session.id} now has Letta conversation ${conversationId} (agent ${agentId})`)
        const after = configOptions(session.settings)
        if (!Equal.equals(before, after)) yield* emit(session, { _tag: "ConfigOptions", options: after })
        return attachment
      })

      /** The stored conversation behind a session, and its agent. */
      const storedConversation = Effect.fnUntraced(
        function*(conn: LettaConnection, sessionId: string, conversationId: string, cwd: string) {
          const notFound = new SessionNotFound({ sessionId })
          const retrieved = yield* conn.call(
            (request_id) => ({ type: "conversation_retrieve", request_id, conversation_id: conversationId }),
            ConversationRetrieveResponse
          ).pipe(Effect.mapError(() => notFound))
          const conversation = retrieved.conversation
          if (conversation === null) return yield* notFound
          const agentId = conversation.agent_id ?? Option.getOrUndefined(yield* agents.find(conn, cwd))
          if (agentId === undefined) return yield* notFound
          return { agentId, conversation }
        }
      )

      /**
       * Opens a session on a stored conversation in a new scope: Letta and the
       * client's MCP servers connect concurrently, then the runtime starts with
       * the MCP tools. Replayed history comes before the session goes live: the
       * runtime's frames wait in its subscription until `attach`. The scope is
       * closed again if opening fails.
       */
      const openSession = (
        input: SessionPlace & {
          readonly sessionId: string
          readonly conversationId: string
          readonly replay: boolean
          /** The permission mode to start in when none is configured: a fork starts in its source's. */
          readonly mode?: Option.Option<PermissionMode>
          /** What the conversation was told of its roots: the session's record says, except for a fork. */
          readonly toldRoots?: Option.Option<ReadonlyArray<string>>
        }
      ) =>
        inSessionScope(input, (scope, conn, mcp) =>
          Effect.gen(function*() {
            const stored = yield* storedConversation(conn, input.sessionId, input.conversationId, input.cwd)
            const mode = Option.orElse(config.permissionMode, () => input.mode ?? Option.none())
            const started = yield* startRuntime(conn, scope, {
              agentId: stored.agentId,
              conversationId: Option.some(input.conversationId),
              cwd: input.cwd,
              tools: yield* mcp.tools,
              mode
            })
            const session = yield* makeSession({
              id: input.sessionId,
              agentId: stored.agentId,
              cwd: input.cwd,
              roots: input.roots,
              toldRoots: input.toldRoots ?? (yield* recordedTold(input.sessionId)),
              scope,
              mcp,
              mcpServers: input.mcpServers,
              settings: initialSettings(started.response, yield* settings.catalog(conn), mode),
              commands: [],
              path
            })
            sessions.set(session.id, session)
            const history = input.replay
              ? Option.some(yield* replay(session, conn, input.conversationId))
              : Option.none()
            yield* settle(session, yield* attach(session, started, conn))
            return { session, conversation: stored.conversation, history }
          }))

      // --- operations -------------------------------------------------------

      const openNewSession = Effect.fn("Agent.newSession")(function*(
        input: SessionPlace & { readonly sessionId: string }
      ) {
        const session = yield* openPending(input)
        yield* Effect.logInfo(
          `Opened session ${session.id}` +
            ` (agent ${session.agentId}) in ${input.cwd}` +
            (input.roots.length > 0 ? ` and ${Arr.join(input.roots, ", ")}` : "") +
            (session.mcp.connected.length > 0 ? ` with MCP servers: ${Arr.join(session.mcp.connected, ", ")}` : "") +
            "; Letta creates its conversation with the first prompt"
        )
        return yield* publish(session, Option.none())
      })

      /**
       * Until this returns the session's id, nobody else knows it, so an
       * interrupted request closes the session. Once it has returned, the session
       * is the caller's.
       */
      const newSession = (input: SessionPlace) =>
        sessionIds.make.pipe(
          Effect.flatMap((sessionId) =>
            openNewSession({ ...input, sessionId }).pipe(Effect.onInterrupt(() => closeOpenSession(sessionId)))
          )
        )

      const loadSession = Effect.fn("Agent.loadSession")(function*(
        input: SessionPlace & { readonly sessionId: string; readonly replay: boolean }
      ) {
        // A deleted session is unknown from then on, under every id its conversation has.
        if (yield* sessionIds.forgotten(input.sessionId)) {
          return yield* new SessionNotFound({ sessionId: input.sessionId })
        }
        const open = sessions.get(input.sessionId)
        // A session reopened from another directory, with other MCP servers or with other roots gets a
        // new runtime: the roots are what its MCP servers were given at connect, and Letta's runtime is
        // the session's, so the two are replaced together.
        const existing = open !== undefined && open.cwd === input.cwd &&
            Equal.equals(open.mcpServers, input.mcpServers) && Equal.equals(open.roots, input.roots)
          ? open
          : undefined
        if (open !== undefined && existing === undefined) yield* closeOpenSession(open.id)
        /** Replaying a session without a conversation: nothing but the end of the replay. */
        const nothing = (session: Session) =>
          input.replay ? Effect.asSome(replayNothing(session)) : Effect.succeed(Option.none<ReplayResult>())
        if (existing !== undefined) {
          if (Option.isNone(existing.attachment)) return yield* publish(existing, yield* nothing(existing))
          const attachment = yield* ensureAttached(existing, existing.attachment.value)
          // The session is live, perhaps mid-turn: the replay holds its events (see `replay`).
          const history = input.replay
            ? Option.some(yield* replay(existing, attachment.connection, attachment.runtime.conversation_id))
            : Option.none()
          return yield* publish(existing, history)
        }
        const conversationId = sessionIds.isProvisional(input.sessionId)
          ? yield* sessionIds.conversationOf(input.sessionId)
          : Option.some(input.sessionId)
        if (Option.isNone(conversationId)) {
          // A session that never had a prompt: there is nothing to replay, and still no conversation.
          const pending = yield* openPending(input)
          return yield* publish(pending, yield* nothing(pending))
        }
        const { conversation, history, session } = yield* openSession({
          ...input,
          conversationId: conversationId.value
        })
        yield* recordRoots(session)
        const title = Option.filter(
          Option.fromNullishOr(conversation.summary ?? conversation.description),
          Str.isNonEmpty
        )
        const updatedAt = Option.filter(Option.fromNullishOr(conversation.last_message_at), Str.isNonEmpty)
        // Not history: it follows the replay, whose end is already out.
        if (Option.isSome(title)) {
          yield* emit(session, {
            _tag: "SessionInfo",
            title: title.value,
            ...(Option.isSome(updatedAt) ? { updatedAt: updatedAt.value } : {})
          })
        }
        return yield* publish(session, history)
      }, (effect, input) => withSessionLock(input.sessionId)(effect))

      const listSessions = Effect.fn("Agent.listSessions")(function*(input: {
        readonly cwd: Option.Option<string>
        readonly cursor: Option.Option<string>
      }) {
        const conn = yield* connection
        const agentId = yield* agents.find(conn, Option.getOrElse(input.cwd, () => host.cwd))
        if (Option.isNone(agentId)) return { sessions: [], nextCursor: Option.none<string>() }
        const grace = Dropped.graceOf(conn, config.droppedAnswerGrace)
        const page = (limit: number) =>
          Dropped.orDropped(
            conn,
            grace,
            conn.call(
              (request_id) => ({
                type: "conversation_list",
                request_id,
                query: {
                  agent_id: agentId.value,
                  limit,
                  order: "desc",
                  order_by: "last_message_at",
                  after: Option.getOrUndefined(input.cursor)
                }
              }),
              ConversationListResponse
            )
          ).pipe(Effect.map(Option.map((response) => ({ response, limit }))))
        // A conversation's record lists the ids of its messages, so a page of long conversations can be
        // over what Letta Code sends at a time. Such a page is asked for again with fewer of them.
        const listed = yield* Effect.findFirstFilter(
          LIST_LIMITS,
          (limit) => Effect.map(page(limit), Result.fromOption(() => limit))
        ).pipe(Effect.mapError(unavailable))
        if (Option.isNone(listed)) {
          return yield* new AgentUnavailable({
            message: "Letta Code sent no list of conversations, most likely because the record of one conversation " +
              `is larger than the ${Dropped.FRAME_LIMIT} it sends at a time`,
            auth: false
          })
        }
        const { limit, response } = listed.value
        const cwdMap = yield* conn.call((request_id) => ({ type: "get_cwd_map", request_id }), GetCwdMapResponse).pipe(
          Effect.map((r) => r.cwd_map ?? {}),
          Effect.orElseSucceed((): Record<string, string> => ({}))
        )
        // A conversation `session/delete` forgot is still in Letta, and is not listed here.
        const requested = Option.map(input.cwd, (dir) => path.resolve(dir))
        const summaries = yield* Effect.forEach(
          Arr.filter(response.conversations, (c) => c.archived !== true),
          Effect.fnUntraced(function*(c) {
            const record = yield* sessionIds.listing(c.id)
            if (Option.isNone(record)) return Option.none<SessionSummary>()
            const id = record.value.sessionId
            const open = sessions.get(id)
            const mapped = cwdMap[`conversation:${c.id}`] ?? open?.cwd
            if (Option.isSome(requested) && (mapped === undefined || path.resolve(mapped) !== requested.value)) {
              return Option.none<SessionSummary>()
            }
            return Option.some<SessionSummary>({
              sessionId: id,
              cwd: mapped ?? host.cwd,
              title: Option.fromNullishOr(c.summary ?? c.description).pipe(Option.filter((t) => t !== "")),
              updatedAt: Option.fromNullishOr(c.last_message_at ?? c.updated_at ?? c.created_at),
              additionalDirectories: open?.roots ?? record.value.additionalDirectories ?? []
            })
          }),
          { concurrency: 6 }
        )
        const last = response.conversations.at(-1)
        return {
          sessions: Arr.getSomes(summaries),
          nextCursor: response.conversations.length >= limit && last !== undefined
            ? Option.some(last.id)
            : Option.none()
        }
      })

      const wasCancelled = (session: Session, received: number) =>
        session.closed || session.heldCancellations !== received

      /** Makes a new turn the session's turn; `trace` is its prompt's diagnostics, begun when the prompt arrived. */
      const beginTurn = Effect.fnUntraced(function*(
        session: Session,
        trace: TurnTrace.TurnTrace,
        state: { readonly command: boolean; readonly messageId: Option.Option<string>; readonly received: number }
      ) {
        const turn: Turn.Turn = {
          // A prompt with an idempotency key brings its id; any other gets a new one.
          clientMessageId: Option.isSome(state.messageId) ? state.messageId.value : yield* uuid,
          done: yield* Deferred.make<TurnResult>(),
          runs: new Set(),
          preexisting: new Set(session.backgroundSubagents),
          phase: state.command ? Turn.Phase.Running() : Turn.Phase.Submitted({ started: false, early: Option.none() }),
          cancelRequested: false,
          error: Option.none(),
          began: trace.received,
          trace,
          streamed: false
        }
        TurnTrace.identify(
          trace,
          turn.clientMessageId,
          Option.map(session.attachment, (attachment) => attachment.runtime.conversation_id)
        )
        // An autonomous Letta turn owns no prompt lock. Its cleanup must
        // finish before this prompt installs its own state.
        while (Option.isSome(session.finishing)) {
          yield* Effect.interruptible(Deferred.await(session.finishing.value))
        }
        // A cancel or close can arrive during cleanup. Do not yield between this check and taking ownership.
        if (wasCancelled(session, state.received)) return yield* new PromptCancelled({ sessionId: session.id })
        session.turn = Option.some(turn)
        session.localCommand = state.command
        return turn
      })

      /** Whether `turn` is still the session's turn: nothing has ended it. */
      const owns = (session: Session, turn: Turn.Turn) => Option.exists(session.turn, (current) => current === turn)

      /**
       * The client's handle on a turn that has begun. The turn lock follows the
       * turn, not the request: it is released when the turn ends, so a turn
       * that was cancelled cannot hold up the next prompt.
       */
      const handleOf = (session: Session, turn: Turn.Turn, release: Effect.Effect<void>) =>
        Deferred.await(turn.done).pipe(
          Effect.ensuring(release),
          Effect.forkIn(session.scope),
          Effect.as<PromptHandle>({
            messageId: turn.clientMessageId,
            completion: Deferred.await(turn.done),
            cancel: Effect.suspend(() => owns(session, turn) ? cancel(session.id, "keep") : Effect.void)
          })
        )

      const runCommand = Effect.fnUntraced(function*(
        session: Session,
        attachment: Attachment,
        prompt: ReadonlyArray<ContentBlock>,
        command: { readonly name: string; readonly args: string },
        turn: Turn.Turn,
        release: Effect.Effect<void>
      ) {
        const messageId = turn.clientMessageId
        // A command is not queued: lacp calls it, and its answer ends the turn.
        turn.trace.disposition = Option.some("command")
        yield* noteStarted(turn)
        yield* logTurn(session, `Running the /${command.name} command`)
        yield* emit(session, { _tag: "UserMessage", messageId, content: prompt })
        yield* setForeground(deps, session, "running")
        // `/compact` is a compaction with a real start and end: the command's call and its answer.
        const compacting = command.name === Translator.COMPACT_COMMAND
        if (compacting) yield* openCompaction(deps, session)
        const handle = yield* handleOf(session, turn, release)
        yield* Effect.gen(function*() {
          const result = yield* attachment.connection.call(
            (request_id) => ({
              type: "execute_command",
              request_id,
              command_id: command.name,
              runtime: attachment.runtime,
              ...(command.args === "" ? {} : { args: command.args })
            }),
            ExecuteCommandResponse,
            { timeout: "10 minutes" }
          ).pipe(Effect.result)
          const expected = session.turn
          // A command that outlived its (cancelled) turn has nothing left to report.
          if (!Option.exists(session.turn, (current) => current === turn)) return
          const output = result._tag === "Success" ? result.success.output ?? "" : result.failure.message
          if (compacting) {
            yield* closeCompaction(
              deps,
              session,
              result._tag === "Success" ? { status: "completed" } : { status: "failed", error: output }
            )
          }
          if (output !== "") {
            yield* emit(session, { _tag: "AgentMessageChunk", messageId: yield* uuid, content: Content.text(output) })
          }
          yield* completeTurn(
            deps,
            session,
            result._tag === "Success"
              ? { stopReason: "end_turn", error: Option.none() }
              : { stopReason: "error", error: Option.some({ code: -32603, message: output }) },
            "command",
            expected
          )
        }).pipe(Effect.forkIn(session.scope))
        return handle
      })

      /** The keyed prompts the session's record lists as inserted. */
      const recordedPrompts = (session: Session) =>
        sessionIds.read(session.id).pipe(
          Effect.map(
            Option.match({ onNone: (): ReadonlyArray<string> => [], onSome: (record) => record.promptIds ?? [] })
          )
        )

      /**
       * Lists a keyed prompt Letta accepted in the session's record, so its key
       * is known to a later lacp too. The caller holds the turn lock, so one
       * prompt at a time reads and rewrites the list.
       */
      const recordPrompt = Effect.fnUntraced(function*(session: Session, messageId: string) {
        const ids = yield* recordedPrompts(session)
        const next = PromptKeys.remember(ids, messageId)
        if (next !== ids) yield* sessionIds.upsert(session.id, { promptIds: next })
      })

      /**
       * The answer to a prompt that is already in the conversation: its id,
       * and no turn of its own. Its turn ran, or runs, under the first attempt.
       */
      const alreadyInserted = (messageId: string): PromptHandle => ({
        messageId,
        completion: Effect.succeed({ stopReason: "end_turn", error: Option.none() }),
        cancel: Effect.void
      })

      /**
       * Inserts a prompt as the session's next turn. `keyed` is the message id
       * of a prompt that came with an idempotency key. `received` is the
       * session's count of held cancellations when the prompt arrived. `trace`
       * is the prompt's diagnostics: the turn takes it over, and ends it.
       *
       * The caller runs it uninterruptibly (see {@link prompt}). The waits a
       * prompt can be withdrawn from are made interruptible here, one by one.
       * Everything from the turn's beginning to its handle is not: an
       * interrupt in there would leave a turn Letta may run with no owner,
       * which never ends for the client.
       */
      const insertTraced = Effect.fnUntraced(function*(
        session: Session,
        blocks: ReadonlyArray<SupportedBlock>,
        keyed: Option.Option<string>,
        received: number,
        trace: TurnTrace.TurnTrace
      ) {
        const sessionId = session.id
        /**
         * Fails if a cancel that covers held prompts, or a close, came after
         * this prompt arrived. Checked up to the moment the prompt is sent to
         * Letta and never after: an inserted prompt is not answered with an error.
         */
        const unlessCancelled = Effect.suspend(() =>
          wasCancelled(session, received) ? Effect.fail(new PromptCancelled({ sessionId })) : Effect.void
        )
        // Waiting for the previous turn stays interruptible even where the caller makes
        // inserting the prompt uninterruptible (the v2 receipt).
        if (!(yield* Semaphore.takeIfAvailable(session.turnLock, 1))) {
          yield* Effect.interruptible(Semaphore.take(session.turnLock, 1)).pipe(
            TurnTrace.waiting(Option.some(trace), "previous_turn")
          )
        }
        const release = Semaphore.release(session.turnLock, 1).pipe(Effect.asVoid)
        return yield* Effect.gen(function*() {
          // The lock is free only once the cancelled turn has ended, so its idle is out by now.
          yield* unlessCancelled
          const before = session.attachment
          yield* TurnTrace.openWait(trace, "setup")
          const attachment = yield* Effect.interruptible(materialize(session))
          // Only a conversation that was created, or attached again after a restart, was waited for.
          if (Option.exists(before, (current) => current === attachment)) TurnTrace.dropWait(trace, "setup")
          else yield* TurnTrace.closeWait(trace, "setup")
          // Creating the conversation takes a while, and no turn is there to cancel meanwhile.
          yield* unlessCancelled
          const command = slashCommand(plainText(blocks), session.commands)
          // A command's message lives only in this session, so its key does too: it is not recorded.
          if (Option.isSome(command)) {
            const turn = yield* beginTurn(session, trace, { command: true, messageId: keyed, received })
            return yield* runCommand(session, attachment, blocks, command.value, turn, release)
          }

          /**
           * Letta did not take the prompt: the turn never began. Other work of Letta's may have
           * streamed while the prompt was on its way, and its end was kept for the turn
           * (`early`): with the turn gone, that end closes what the work opened.
           */
          const withdraw = Effect.suspend(() => {
            const early = turn.phase._tag === "Submitted" ? turn.phase.early : Option.none()
            if (owns(session, turn) && Option.isNone(session.finishing)) session.turn = Option.none()
            session.ownMessages.delete(clientMessageId)
            return Option.isSome(early) ? onTurnFinished(deps, session, early.value.frame) : Effect.void
          })
          // The agent is told the session's roots with the first prompt after they changed (Workspace.ts).
          const listing = session.roots.length === 0 && Option.match(session.toldRoots, {
              onNone: () => true,
              onSome: (told) => told.length === 0
            })
            ? Option.none()
            : Option.some(yield* Effect.interruptible(Workspace.listing(fs, path, session.cwd, session.roots)))
          const reminder = Option.flatMap(listing, (list) => Workspace.notice(session.cwd, list, session.toldRoots))
          const body = yield* toLettaContent(path, blocks)
          const content = Option.isSome(reminder) ? withReminder(reminder.value, body) : body
          // The model may ask the user questions only where the client can be asked them.
          const tools = Questions.toolSelection(yield* deps.asksQuestions)
          const turn = yield* beginTurn(session, trace, { command: false, messageId: keyed, received })
          const clientMessageId = turn.clientMessageId
          session.ownMessages.add(clientMessageId)
          yield* TurnTrace.step(trace, "submitted")
          yield* logTurn(session, "Sending the prompt to Letta")
          const accepted = yield* attachment.connection.call(
            (request_id) => ({
              type: "input",
              request_id,
              runtime: attachment.runtime,
              payload: {
                kind: "create_message",
                messages: [{ role: "user", content, client_message_id: clientMessageId }],
                ...tools
              }
            }),
            InputAccepted,
            { timeout: "60 seconds" }
          ).pipe(
            Effect.mapError((error) => new PromptRejected({ message: error.message })),
            Effect.tapError((error) =>
              logTurn(session, `Letta did not take the prompt: ${error.message}`, "Info").pipe(Effect.andThen(withdraw))
            )
          )
          if (!accepted.accepted) {
            const message = accepted.error ?? "Letta Code did not accept the prompt"
            yield* logTurn(session, `Letta did not take the prompt: ${message}`, "Info")
            yield* withdraw
            return yield* new PromptRejected({ message })
          }
          if (Predicate.isBoolean(accepted.duplicate_owner_live)) {
            // Letta already has a message with this id and inserted nothing: no turn begins and
            // no frame follows, so the prompt is answered as the retry it is and the lock given back.
            yield* logTurn(session, "Letta already has the prompt: answering it as a retry", "Info")
            yield* withdraw
            yield* TurnTrace.end(trace, { outcome: "duplicate", endedBy: "not_accepted" })
            if (Option.isSome(keyed)) yield* recordPrompt(session, clientMessageId)
            yield* release
            return alreadyInserted(clientMessageId)
          }
          if (Option.isSome(keyed)) yield* recordPrompt(session, clientMessageId)
          if (Option.isSome(reminder) && Option.isSome(listing)) {
            const told = Workspace.told(listing.value)
            session.toldRoots = Option.some(told)
            yield* sessionIds.upsert(session.id, { toldDirectories: told })
            yield* logTurn(
              session,
              told.length > 0
                ? `Told the agent the session's additional directories: ${Arr.join(told, ", ")}`
                : "Told the agent the session has no additional directories any more",
              "Info"
            )
          }
          if (!owns(session, turn)) {
            // The turn was ended while the prompt was on its way: the session closed, or the connection
            // dropped. The client has been told so, and is told nothing of a turn after that. Letta
            // has the prompt all the same, so it is asked to stop, and the turn's handle is its end.
            yield* logTurn(session, "Letta accepted a prompt whose turn had ended meanwhile; asking it to stop", "Info")
            session.ownMessages.delete(clientMessageId)
            yield* attachment.connection.call(
              (request_id) => ({ type: "abort_message", request_id, runtime: attachment.runtime }),
              AbortMessageResponse,
              { timeout: "10 seconds" }
            ).pipe(Effect.ignore, Effect.forkIn(layerScope))
            return yield* handleOf(session, turn, release)
          }
          // Letta's disposition is fixed, but replay may still hold these updates.
          // Publish the turn's begin while holding the live gate so a terminal
          // loop_error that already called completeTurn cannot interleave its
          // idle with this fiber's UserMessage/running (and wedge foreground).
          const queued = accepted.disposition === "queued"
          const published = yield* Semaphore.withPermits(session.live, 1)(Effect.gen(function*() {
            if (!owns(session, turn)) return false
            // Raw client: we already hold `session.live`; `live.emit` would nest.
            yield* client.emit(session.id, { _tag: "UserMessage", messageId: clientMessageId, content: blocks })
            if (session.foreground !== "running") {
              session.foreground = "running"
              yield* client.emit(session.id, { _tag: "State", state: "running" })
            }
            return true
          }))
          if (!published) return yield* handleOf(session, turn, release)
          const early = Turn.accept(turn, queued)
          trace.disposition = Option.some(turn.phase._tag === "Queued" ? "queued" : "started")
          yield* TurnTrace.step(trace, "accepted")
          if (turn.phase._tag === "Queued") yield* TurnTrace.openWait(trace, "letta_queue")
          yield* noteStarted(turn)
          yield* logTurn(
            session,
            turn.phase._tag === "Queued" ? "Letta queued the prompt" : "Letta accepted the prompt"
          )
          if (Option.isSome(early) && owns(session, turn)) yield* onTurnFinished(deps, session, early.value)
          const handle = yield* handleOf(session, turn, release)
          // A cancel that came before Letta's answer waited for it (see `cancel`).
          if (turn.cancelRequested) yield* handle.cancel
          return handle
        }).pipe(Effect.onError(() => release))
      })

      /**
       * Inserts a prompt (see {@link insertTraced}) with its diagnostics, begun
       * here, as the prompt arrives. A prompt that fails ends them: no turn will.
       */
      const insert = (
        session: Session,
        blocks: ReadonlyArray<SupportedBlock>,
        keyed: Option.Option<string>,
        received: number
      ) =>
        Effect.flatMap(
          TurnTrace.begin(session.id),
          (trace) =>
            insertTraced(session, blocks, keyed, received, trace).pipe(
              Effect.onError(() =>
                TurnTrace.end(trace, {
                  outcome: "rejected",
                  endedBy: trace.steps.submitted === undefined ? "not_sent" : "not_accepted"
                }).pipe(Effect.flatMap(Option.match({
                  onNone: () => Effect.void,
                  onSome: (summary) =>
                    Effect.logDebug("The prompt did not become a turn").pipe(
                      Effect.annotateLogs({
                        session: session.id,
                        elapsed: TurnTrace.elapsed(summary),
                        ...TurnTrace.annotations(summary)
                      })
                    )
                })))
              )
            )
        )

      /** A keyed prompt's first attempt: answered from the record if a lacp before this one inserted it. */
      const insertKeyed = Effect.fnUntraced(function*(
        session: Session,
        blocks: ReadonlyArray<SupportedBlock>,
        key: string,
        received: number
      ) {
        const messageId = yield* PromptKeys.messageId(digest, session.id, key)
        const completed = session.completedSubmissions.get(messageId)
        if (completed !== undefined) {
          return { messageId, completion: Effect.succeed(completed), cancel: Effect.void } satisfies PromptHandle
        }
        if (Arr.contains(yield* recordedPrompts(session), messageId)) return alreadyInserted(messageId)
        return yield* insert(session, blocks, Option.some(messageId), received)
      })

      const prompt = Effect.fn("Agent.prompt")(function*(
        sessionId: string,
        content: ReadonlyArray<ContentBlock>,
        key: Option.Option<string> = Option.none()
      ) {
        // Noted as the prompt arrives, before it waits for a session that is being opened again or
        // replayed: a cancel from here on covers this prompt.
        const arrived = sessions.get(sessionId)
        const noted = arrived?.heldCancellations
        const session = yield* Effect.interruptible(getSession(sessionId))
        // Before the key is looked at and before anything is held or sent: a prompt lacp cannot pass on
        // whole is not inserted, and its key stays unused.
        const blocks = yield* Result.match(supported(content), {
          onFailure: (contentType) => Effect.fail(new UnsupportedContent({ contentType })),
          onSuccess: (accepted) => Effect.succeed(accepted)
        })
        // A session opened anew meanwhile counts from its own beginning.
        const received = session === arrived && noted !== undefined ? noted : session.heldCancellations
        if (Option.isNone(key)) return yield* insert(session, blocks, key, received)
        // An attempt with a key this session has seen gets the first attempt's answer, also
        // while that one is still held. Waiting for it can be cancelled like a held prompt.
        const first = session.submissions.get(key.value)
        if (first !== undefined) return yield* Effect.interruptible(Deferred.await(first))
        // Nothing may run between the lookup above and this, or two attempts would both be the first.
        const answer = Deferred.makeUnsafe<PromptHandle, AgentError>()
        session.submissions.set(key.value, answer)
        return yield* insertKeyed(session, blocks, key.value, received).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) {
              // A completed handle would keep the turn and its cancellation
              // closure alive indefinitely. Preserve only its result.
              return exit.value.completion.pipe(
                Effect.tap((result) => Effect.sync(() => {
                  session.completedSubmissions.set(exit.value.messageId, result)
                  session.submissions.delete(key.value)
                })),
                Effect.interruptible,
                Effect.forkIn(session.scope),
                Effect.andThen(Deferred.done(answer, exit))
              )
            }
            // An error leaves the key unused: the next attempt is a new first one.
            session.submissions.delete(key.value)
            // A first attempt its client withdrew while it was held never ran.
            return Cause.hasInterruptsOnly(exit.cause)
              ? Deferred.fail(answer, new PromptCancelled({ sessionId }))
              : Deferred.done(answer, exit)
          })
        )
      }, Effect.uninterruptible)

      const cancel = Effect.fn("Agent.cancel")(function*(sessionId: string, held: "keep" | "reject") {
        const session = sessions.get(sessionId)
        if (session === undefined) return
        // Also with no turn running: a prompt may hold the turn lock while its conversation is created.
        if (held === "reject") session.heldCancellations++
        if (Option.isSome(session.finishing)) return
        // The user stopped the work: the questions it asked are no longer waited for.
        const current = session.turn
        yield* withdrawQuestions(session)
        if (session.turn !== current || Option.isSome(session.finishing)) return
        if (Option.isNone(session.turn)) {
          // Work of Letta's own that was only kept open for its questions ends with them.
          if (Option.isSome(session.heldWork)) {
            yield* completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "cancel")
            return
          }
          // A late publish after a terminal error can leave foreground running with no turn.
          if (session.foreground !== "idle" && Option.isNone(session.finishing)) {
            session.foreground = "idle"
            yield* emit(session, { _tag: "State", state: "idle", stopReason: "cancelled" })
          }
          return
        }
        const turn = session.turn.value
        // Letta may still refuse the prompt, or replay may be holding its running state.
        // Apply the cancel after publishing an accepted turn. A refused prompt has none.
        if (turn.phase._tag === "Submitted") {
          turn.cancelRequested = true
          yield* logTurn(session, "Cancelling the turn once Letta has answered its prompt")
          return
        }
        // Only waiting for background work: stop waiting (the work itself carries on in Letta).
        if (Turn.waitingForBackground(turn)) {
          yield* completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "cancel")
          return
        }
        /** Ends the turn without waiting for Letta to report its end, dropping the turn's late output. */
        const abandon = (reason: string, by: TurnTrace.EndedBy) =>
          Effect.suspend(() =>
            Option.isSome(session.turn) && session.turn.value === turn
              ? logTurn(session, reason).pipe(
                Effect.andThen(Effect.sync(() => turn.runs.forEach((run) => session.abandonedRuns.add(run)))),
                Effect.andThen(completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, by))
              )
              : Effect.void
          )
        yield* logTurn(session, "Cancelling the turn")
        const attachment = session.attachment
        if (Option.isSome(attachment)) {
          yield* attachment.value.connection.call(
            (request_id) => ({ type: "abort_message", request_id, runtime: attachment.value.runtime }),
            AbortMessageResponse,
            { timeout: "10 seconds" }
          ).pipe(
            // Letta reports the end of an aborted turn only once the model request settles,
            // which can take as long as the model stays silent; its acknowledgement is enough.
            Effect.flatMap((response) =>
              response.aborted === true
                ? abandon("Letta acknowledged the cancellation", "cancel_acknowledged")
                : Effect.void
            ),
            Effect.catch((error) => Effect.logWarning(`Letta did not acknowledge the cancellation: ${error.message}`)),
            Effect.annotateLogs("session", session.id),
            Effect.forkIn(session.scope)
          )
        }
        // If Letta never reports the end of the turn, end it ourselves.
        yield* Effect.sleep(config.cancelGrace).pipe(
          Effect.andThen(abandon(
            `Letta did not end the cancelled turn within ${Duration.format(config.cancelGrace)}; ending it`,
            "cancel_grace"
          )),
          Effect.forkIn(session.scope)
        )
      })

      const setConfigOption = Effect.fn("Agent.setConfigOption")(
        function*(sessionId: string, configId: string, value: string) {
          const session = yield* getSession(sessionId)
          yield* withConversation(session, {
            // Kept until the first prompt creates the conversation.
            pending: settings.choose(session.settings, configId, value),
            attached: (attachment) => settings.set(session.settings, targetOf(attachment), configId, value)
          })
          const options = configOptions(session.settings)
          yield* emit(session, { _tag: "ConfigOptions", options })
          return options
        }
      )

      /** Closes a session; the caller holds its lock. */
      const closeOpenSession = Effect.fnUntraced(function*(sessionId: string) {
        const session = sessions.get(sessionId)
        if (session === undefined) return
        // The prompts waiting for the turn must not run on a closed session. If the close is
        // itself cancelled below, the session stays open and they have still been dropped.
        session.heldCancellations++
        if (Option.isSome(session.turn)) {
          const done = session.turn.value.done
          yield* cancel(sessionId, "keep")
          yield* Deferred.await(done).pipe(Effect.timeoutOption("5 seconds"))
          if (Option.isSome(session.turn)) {
            yield* completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "session_closed")
          }
        } else if (Option.isSome(session.heldWork)) {
          // Kept open for Letta's questions, which close with the session.
          yield* completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "session_closed")
        }
        // Waiting above can be cancelled, leaving the session open; from here it must end whole.
        yield* Effect.uninterruptible(Effect.suspend(() => {
          sessions.delete(sessionId)
          session.closed = true
          return Scope.close(session.scope, Exit.void)
        }))
      })

      const closeSession = Effect.fn("Agent.closeSession")(function*(sessionId: string) {
        yield* withSessionLock(sessionId)(closeOpenSession(sessionId))
      })

      /**
       * Closes the session, then forgets it; the caller holds its lock.
       * Returns the conversation forgotten with it.
       *
       * The order is the spec's: the session's work is cancelled and its
       * resources freed before it is deleted. An interrupt while the close
       * waits for the turn leaves the session open and not forgotten. Once
       * the session is closed, the rest is one uninterruptible step, and it
       * ends in a single file written whole (`SessionIds.forget`): the session
       * is forgotten, or it is still listed and can be opened.
       */
      const forgetSession = Effect.fnUntraced(function*(sessionId: string) {
        const session = sessions.get(sessionId)
        yield* closeOpenSession(sessionId)
        return yield* Effect.uninterruptible(Effect.gen(function*() {
          // A first prompt may be creating the conversation right now: it is this session's too.
          if (session !== undefined) yield* Semaphore.withPermits(session.setupLock, 1)(Effect.void)
          const conversationId = session === undefined
            ? Option.none<string>()
            : Option.map(session.attachment, (attachment) => attachment.runtime.conversation_id)
          return yield* sessionIds.forget(sessionId, conversationId)
        }))
      })

      const deleteSession = Effect.fn("Agent.deleteSession")(function*(sessionId: string) {
        const conversationId = yield* withSessionLock(sessionId)(forgetSession(sessionId))
        if (Option.isNone(conversationId)) {
          yield* Effect.logInfo(`Forgot session ${sessionId}, which had no Letta conversation`)
          return
        }
        yield* Effect.logInfo(
          `Forgot session ${sessionId}: Letta conversation ${conversationId.value} is hidden from this lacp ` +
            "and was not changed in Letta"
        )
        // The same conversation open under another of its ids is the deleted session too.
        const others = Arr.filter(
          Arr.fromIterable(sessions.values()),
          (session) =>
            session.id !== sessionId &&
            (session.id === conversationId.value ||
              Option.exists(session.attachment, (a) => a.runtime.conversation_id === conversationId.value))
        )
        yield* Effect.uninterruptible(Effect.forEach(others, (session) => closeSession(session.id), { discard: true }))
      })

      // --- forking -----------------------------------------------------------

      /**
       * What a fork starts from; the caller holds the source's lock. No
       * conversation means a source that is open and never had a prompt.
       */
      const forkSource = Effect.fnUntraced(function*(conn: LettaConnection, sessionId: string, cwd: string) {
        // A deleted session is unknown under every id its conversation has, as for a resume.
        if (yield* sessionIds.forgotten(sessionId)) return yield* new SessionNotFound({ sessionId })
        const open = sessions.get(sessionId)
        if (open !== undefined) {
          // A first prompt may be creating the conversation right now: the fork is of that one.
          yield* Semaphore.withPermits(open.setupLock, 1)(Effect.void)
          return {
            conversationId: Option.map(open.attachment, (attachment) => attachment.runtime.conversation_id),
            settings: Option.some(open.settings),
            toldRoots: open.toldRoots
          }
        }
        const conversationId = sessionIds.isProvisional(sessionId)
          ? yield* sessionIds.conversationOf(sessionId)
          : Option.some(sessionId)
        // An id of lacp's that is not open and has no conversation names nothing to copy.
        if (Option.isNone(conversationId)) return yield* new SessionNotFound({ sessionId })
        yield* storedConversation(conn, sessionId, conversationId.value, cwd)
        return {
          conversationId,
          settings: Option.none<SessionSettings>(),
          toldRoots: yield* recordedTold(sessionId)
        }
      })

      /**
       * Undoes a fork that did not finish: the child is closed and its record
       * removed, so no session is left that the client was not given.
       *
       * A conversation Letta already made for it stays in Letta, as every
       * conversation does: lacp deletes none. It is forgotten here, as
       * `session/delete` forgets one, so the failed fork does not turn up in
       * `session/list` under the conversation's own id.
       */
      const abandonFork = (childId: string, copy: Option.Option<string>) =>
        withSessionLock(childId)(closeOpenSession(childId)).pipe(
          Effect.andThen(sessionIds.remove(childId)),
          Effect.andThen(Option.match(copy, {
            onNone: () => Effect.void,
            onSome: (conversationId) =>
              sessionIds.forget(conversationId).pipe(
                Effect.matchEffect({
                  onSuccess: () =>
                    Effect.logWarning(
                      `The fork into Letta conversation ${conversationId} could not be opened as a session: the ` +
                        "conversation stays in Letta and is hidden from this lacp"
                    ),
                  onFailure: (error) =>
                    Effect.logWarning(
                      `The fork into Letta conversation ${conversationId} could not be opened as a session, and ` +
                        `the conversation could not be hidden, so it lists under its own id: ${error.message}`
                    )
                })
              )
          }))
        )

      const forkSession = Effect.fn("Agent.forkSession")(function*(
        input: SessionPlace & { readonly sessionId: string }
      ) {
        const conn = yield* connection
        // An id of its own: keyed prompt ids derive from it (PromptKeys.ts), and Letta's
        // record of the source's prompts is not copied, so the child must not reuse them.
        const childId = yield* sessionIds.make
        /** The conversation Letta made for the child, from the moment it exists. */
        const made = { conversationId: Option.none<string>() }
        return yield* Effect.gen(function*() {
          // Under the source's lock: the source is not opened, closed or deleted meanwhile.
          // Not under its turn lock: a fork never waits for the source's turn, which may be
          // waiting for the user. Letta copies what it has stored at that moment.
          const source = yield* withSessionLock(input.sessionId)(Effect.gen(function*() {
            const from = yield* forkSource(conn, input.sessionId, input.cwd)
            if (Option.isNone(from.conversationId)) return from
            const conversationId = from.conversationId.value
            // Not interruptible: once Letta has made the copy, lacp must know its id to account for it.
            yield* conn.call(
              (request_id) => ({ type: "conversation_fork", request_id, conversation_id: conversationId }),
              ConversationForkResponse,
              { timeout: "60 seconds" }
            ).pipe(
              Effect.mapError(unavailable),
              Effect.flatMap((response) => {
                const copy = response.conversation
                return Predicate.isNullish(copy)
                  ? Effect.fail(
                    new AgentUnavailable({
                      message: response.error ?? `Letta Code did not fork conversation ${conversationId}`,
                      auth: false
                    })
                  )
                  : Effect.sync(() => {
                    made.conversationId = Option.some(copy.id)
                  })
              }),
              Effect.uninterruptible
            )
            return from
          }))

          if (Option.isNone(made.conversationId)) {
            // The source never had a prompt, so there is nothing to copy: the child is a new
            // session with the model, effort and mode chosen for the source so far.
            const child = yield* withSessionLock(childId)(openPending({ ...input, sessionId: childId }))
            if (Option.isSome(source.settings)) {
              const chosen = source.settings.value
              child.settings.mode = chosen.mode
              child.settings.model = chosen.model
              child.settings.effort = chosen.effort
              child.settings.contextWindow = chosen.contextWindow
            }
            yield* sessionIds.upsert(childId, { parentSessionId: input.sessionId })
            yield* Effect.logInfo(
              `Forked session ${input.sessionId}, which has no Letta conversation yet, into the new session ${childId}`
            )
            return yield* publish(child, Option.none())
          }

          const conversationId = made.conversationId.value
          // The runtime starts before the response: T3 Code prompts the child without resuming it.
          const { session } = yield* withSessionLock(childId)(openSession({
            ...input,
            sessionId: childId,
            conversationId,
            replay: false,
            mode: Option.flatMap(source.settings, (settings) => settings.mode),
            // The copy holds what the source was told, so the child is told only where its roots differ.
            toldRoots: source.toldRoots
          }))
          yield* sessionIds.upsert(childId, {
            conversationId,
            parentSessionId: input.sessionId,
            ...(session.roots.length > 0 ? { additionalDirectories: session.roots } : {}),
            ...(Option.isSome(source.toldRoots) ? { toldDirectories: source.toldRoots.value } : {})
          })
          yield* Effect.logInfo(
            `Forked session ${input.sessionId} into ${childId}: Letta conversation ${conversationId} ` +
              `(agent ${session.agentId}) is a copy of the source's, which was not changed`
          )
          return yield* publish(session, Option.none())
        }).pipe(
          // Also when the request is cancelled: until it is answered, nobody has the child's id.
          Effect.onError(() => Effect.suspend(() => abandonFork(childId, made.conversationId)))
        )
      })

      return Agent.of({
        warmup: appServer.warmup,
        newSession,
        loadSession,
        listSessions,
        prompt,
        cancel,
        setConfigOption,
        closeSession,
        deleteSession,
        forkSession,
        snapshot: (sessionId) =>
          whenLive(sessionId)(
            Effect.suspend(() =>
              client.emit(sessionId, { _tag: "State", state: sessions.get(sessionId)?.foreground ?? "idle" })
            )
          ),
        foreground: (sessionId) => whenLive(sessionId)(Effect.sync(() => sessions.get(sessionId)?.foreground ?? "idle"))
      })
    })
  )
}
