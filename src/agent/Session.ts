/**
 * A session's record: one ACP session backed by one Letta conversation.
 *
 * The record is mutable. It is written by a few known fibers, and each field
 * below says which (see {@link Session}). `Agent.ts` opens and operates
 * sessions; `Frames.ts` handles their runtime's frames.
 */
import { Deferred, Effect, FiberHandle, Option, type Path, Scope, Semaphore, Stream } from "effect"
import type { Command } from "../domain/Events.ts"
import type { LettaConnection } from "../letta/AppServer.ts"
import { RuntimeExternalToolsUpdateResponse, type RuntimeScope } from "../letta/Protocol.ts"
import * as Translator from "../letta/Translator.ts"
import type * as Bridge from "../mcp/Bridge.ts"
import type { McpServerConfig } from "../mcp/Config.ts"
import type { PromptHandle } from "./Agent.ts"
import type { AgentError } from "./Errors.ts"
import * as Operations from "./Operations.ts"
import type { SessionSettings, Target } from "./Settings.ts"
import type * as Turn from "./Turn.ts"
import * as TurnTrace from "./TurnTrace.ts"

/** A session's runtime on one App Server connection (generation); replaced after a restart. */
export interface Attachment {
  readonly generation: number
  readonly scope: Scope.Closeable
  readonly connection: LettaConnection
  readonly runtime: RuntimeScope
}

/**
 * One ACP session. Its mutable fields are written by these fibers:
 *
 * - the _request fiber_: the fiber running a public operation (`Agent.ts`),
 *   serialized by the setup lock (the conversation and its settings) or the
 *   turn lock (turns);
 * - the _frame fiber_: the attachment's fiber routing the runtime's frames
 *   (`Frames.consume`), one per attachment;
 * - the _turn-ending fibers_: whichever fiber runs `Frames.completeTurn`: the
 *   frame fiber, the held turn's grace fiber, a cancellation's fibers, the
 *   connection watch, a slash command's fiber, or a request fiber (cancel,
 *   close);
 * - the _permission fibers_: one per approval request (`Frames.onControlRequest`),
 *   kept in `permissions` under Letta's `request_id`;
 * - the _question fibers_: one per set of questions Letta's model posted
 *   (`Frames.onQuestion`), kept in `questions` under the tool call's id;
 * - the _tool call fibers_: one per bridged MCP tool call
 *   (`Frames.onExternalToolCall`), kept in `mcpCalls` under Letta's
 *   `request_id`. They write no field of the session.
 *
 * These kinds of fiber are owned by the session's scope and can be interrupted
 * one at a time (`Frames.interruptApproval`, `Frames.interruptQuestion`,
 * `Frames.interruptMcpCall`).
 *
 * All of them reach the client through the session's {@link Session.live} gate.
 */
export interface Session {
  /**
   * The ACP session id: the Letta conversation's id for a session opened on
   * one, lacp's own for a session opened before it had one (see SessionIds).
   */
  readonly id: string
  /** The Letta agent; a session opened without one gets it with its conversation (request fiber). */
  readonly agentId: string
  readonly cwd: string
  /**
   * The session's additional workspace roots (`Workspace.fromWire`). They are
   * fixed for the session: one reopened with other roots is a new session
   * object, as for another directory.
   */
  readonly roots: ReadonlyArray<string>
  /**
   * The roots the conversation was last told (see `Workspace.notice`); none
   * when it was told nothing, or when a compaction may have dropped what it
   * was told. Set by the request fiber once Letta took the prompt that says
   * so, under the turn lock; reset by the fiber that reports a finished
   * compaction.
   */
  toldRoots: Option.Option<ReadonlyArray<string>>
  readonly scope: Scope.Closeable
  readonly translator: Translator.Translator
  readonly turnLock: Semaphore.Semaphore
  /**
   * How many times the prompts lacp was holding were cancelled: by a cancel
   * that covers them, or by a close (request fiber). A prompt notes the count
   * when it arrives and is dropped if the count has moved by the time it would
   * be sent to Letta, so a prompt that arrives after the cancel is not affected.
   */
  heldCancellations: number
  /** Reserve keys before asynchronous hashing so concurrent attempts share cancellation. */
  readonly submissions: Map<string, Deferred.Deferred<PromptHandle, AgentError>>
  /** Compact outcomes preserve retries for this session even past the disk window. */
  readonly completedSubmissions: Map<string, Turn.TurnResult>
  /** The session was closed (request fiber): whatever prompt still gets here is dropped. */
  closed: boolean
  /**
   * The gate to the client, one permit: every event of the session is sent
   * while holding it, and a permission request once it is free. A history
   * replay holds it from its first request to Letta to its last update, so
   * whatever the fibers above send meanwhile waits, in the order they asked,
   * and follows the history (see `replay` in `Agent.ts`).
   */
  readonly live: Semaphore.Semaphore
  /**
   * The approval requests awaiting the client's answer, by Letta's
   * `request_id`. Cleared when the turn ends; closing the session interrupts
   * the rest.
   */
  readonly permissions: Operations.Operations
  /**
   * The questions awaiting the client's answer, by the id of the tool call
   * that posted them. Cleared when the turn ends or is cancelled; closing the
   * session interrupts the rest.
   */
  readonly questions: Operations.Operations
  /** Question tool calls already claimed for an answer or dismissal in this turn. */
  readonly answeredQuestions: Set<string>
  /**
   * The bridged MCP tool calls in flight, by Letta's `request_id`. They
   * outlive the turn; closing the session interrupts them.
   */
  readonly mcpCalls: Operations.Operations
  /** The grace period of a held turn whose background work is done (see Frames.releaseWhenSettled). */
  readonly grace: FiberHandle.FiberHandle<void, never>
  /**
   * The runtime of the session's Letta conversation; none until the session
   * has a conversation (request fiber, under the setup lock).
   */
  attachment: Option.Option<Attachment>
  /** Serializes creating the conversation with config changes made meanwhile. */
  readonly setupLock: Semaphore.Semaphore
  /** The client has the session's commands and config options (they went out with its setup) (request fiber). */
  announced: boolean
  /**
   * Model, effort and mode: a record the Settings service updates on the
   * request fiber; its `mode` also follows Letta's device status (frame fiber).
   */
  readonly settings: SessionSettings
  /** Letta's commands for this runtime (frame fiber, from the device status). */
  commands: ReadonlyArray<Command>
  /** Client message ids of the prompts lacp sent (added by the request fiber, removed when the turn ends or is withdrawn). */
  readonly ownMessages: Set<string>
  /**
   * The ids of the user messages a history replay sent the client (a replay's
   * request fiber). Letta Code runs a prompt again by itself when its server
   * was killed during the turn, and echoes it then: the client has that
   * prompt already (see the `UserEcho` case of `Frames.onDelta`).
   */
  readonly replayedPrompts: Set<string>
  /** Runs of turns lacp ended itself; their late frames are ignored (a cancellation's fibers). */
  readonly abandonedRuns: Set<string>
  /**
   * The unrecognized Letta frame, delta and history row types already logged,
   * so each is logged once (frame fiber; a replay's request fiber for rows).
   */
  readonly unrecognized: Set<string>
  /**
   * Background subagents that will report back (not silent): running in
   * Letta's last snapshot, not yet reported (frame fiber).
   */
  backgroundSubagents: ReadonlySet<string>
  /** Reports of finished background work waiting in Letta's queue (frame fiber). */
  queuedNotifications: number
  /** The client's MCP servers this session was opened with. */
  readonly mcpServers: ReadonlyArray<McpServerConfig>
  /**
   * The session's turn: begun and withdrawn by the request fiber, moved
   * between phases by the frame and request fibers, cleared by the
   * turn-ending fibers.
   */
  turn: Option.Option<Turn.Turn>
  /** A terminal event is being delivered, possibly waiting behind replay. */
  finishing: Option.Option<Deferred.Deferred<void>>
  /**
   * The state the client is shown: set by `Frames.setForeground` (frame,
   * request and permission fibers), reset to idle by the turn-ending fibers.
   */
  foreground: "idle" | "running" | "requires_action"
  readonly deviceStatus: Deferred.Deferred<void>
  /**
   * The compaction the client was told is in progress, by its id: set by the
   * fiber that reports its start (the frame fiber, or a `/compact` command's
   * request fiber), cleared by the one that reports its final status (those,
   * or a turn-ending fiber). Always none while the session is idle.
   */
  compaction: Option.Option<string>
  /** The turn runs a slash command locally (request fiber; reset by the turn-ending fibers). */
  localCommand: boolean
  /**
   * Approval requests awaiting the client's answer: counted up by the frame
   * fiber, down by each permission fiber as it ends (answered, interrupted or
   * replaced), reset by the turn-ending fibers.
   */
  approvals: number
  /**
   * Sets of questions awaiting the client's answer: counted up by the frame
   * fiber, down by each question fiber as it ends, reset by the turn-ending
   * fibers. While it is not zero, Letta's end of the work is not the client's.
   */
  openQuestions: number
  /**
   * Client message ids of the answers lacp sent Letta whose turn Letta has
   * not started yet (question fibers add, the frame fiber removes, the
   * turn-ending fibers reset). Letta runs a turn for each.
   */
  readonly answers: Set<string>
  /**
   * The result of work Letta started on its own (no turn of the client's)
   * and ended while its questions were open or their answers on the way: it
   * stands if nothing follows (frame fiber; reset by the turn-ending fibers).
   */
  heldWork: Option.Option<Turn.TurnResult>
  /** The client's MCP servers, bridged into Letta as external tools. */
  readonly mcp: Bridge.McpBridge
}

export const targetOf = (attachment: Attachment): Target => ({
  connection: attachment.connection,
  runtime: attachment.runtime,
  conversationId: attachment.runtime.conversation_id
})

/** What a session's translators need: its directory, its model's context window and its MCP tools. */
export const translatorContext = (
  path: Path.Path,
  cwd: string,
  settings: SessionSettings,
  mcp: Bridge.McpBridge
): Translator.TranslatorContext => ({
  cwd,
  path,
  contextWindow: () => settings.contextWindow,
  externalTool: (name) => mcp.describe(name)
})

/** Re-registers the bridged tools after an MCP server's tool list changed. */
export const updateTools = Effect.fnUntraced(function*(session: Session) {
  if (Option.isNone(session.attachment)) return
  const { connection: conn, runtime } = session.attachment.value
  if (conn.info.capabilities?.["runtime_external_tools_update"] !== true) {
    yield* Effect.logWarning("This Letta Code cannot update MCP tools live; they refresh on the next session")
    return
  }
  const tools = yield* session.mcp.tools
  yield* conn.call(
    (request_id) => ({
      type: "runtime_external_tools_update",
      request_id,
      updates: [{ runtimes: [runtime], external_tools: [{ tools }] }]
    }),
    RuntimeExternalToolsUpdateResponse
  ).pipe(Effect.catch((error) => Effect.logWarning(`Could not update MCP tools: ${error.message}`)))
})

export interface SessionInput {
  readonly id: string
  readonly agentId: string
  readonly cwd: string
  readonly roots: ReadonlyArray<string>
  /** What the session's conversation was told of its roots so far. */
  readonly toldRoots: Option.Option<ReadonlyArray<string>>
  readonly scope: Scope.Closeable
  readonly mcp: Bridge.McpBridge
  readonly mcpServers: ReadonlyArray<McpServerConfig>
  readonly settings: SessionSettings
  readonly commands: ReadonlyArray<Command>
  /** The host's path module, for the translator. */
  readonly path: Path.Path
}

/**
 * Builds a session with no attachment yet and follows its MCP servers' tool
 * changes in its scope. The caller registers it.
 */
export const makeSession = Effect.fnUntraced(function*(input: SessionInput) {
  const session: Session = {
    id: input.id,
    agentId: input.agentId,
    cwd: input.cwd,
    roots: input.roots,
    toldRoots: input.toldRoots,
    scope: input.scope,
    translator: Translator.make(translatorContext(input.path, input.cwd, input.settings, input.mcp)),
    turnLock: yield* Semaphore.make(1),
    heldCancellations: 0,
    submissions: new Map(),
    completedSubmissions: new Map(),
    closed: false,
    live: yield* Semaphore.make(1),
    permissions: yield* Scope.provide(Operations.make, input.scope),
    questions: yield* Scope.provide(Operations.make, input.scope),
    answeredQuestions: new Set(),
    mcpCalls: yield* Scope.provide(Operations.make, input.scope),
    grace: yield* Scope.provide(FiberHandle.make<void, never>(), input.scope),
    attachment: Option.none(),
    setupLock: yield* Semaphore.make(1),
    announced: false,
    settings: input.settings,
    commands: input.commands,
    ownMessages: new Set(),
    replayedPrompts: new Set(),
    abandonedRuns: new Set(),
    unrecognized: new Set(),
    backgroundSubagents: new Set(),
    queuedNotifications: 0,
    mcpServers: input.mcpServers,
    turn: Option.none(),
    finishing: Option.none(),
    foreground: "idle",
    deviceStatus: yield* Deferred.make<void>(),
    compaction: Option.none(),
    localCommand: false,
    approvals: 0,
    openQuestions: 0,
    answers: new Set(),
    heldWork: Option.none(),
    mcp: input.mcp
  }
  yield* input.mcp.changes.pipe(Stream.runForEach(() => updateTools(session)), Effect.forkIn(input.scope))
  // A turn still open when the scope closes (lacp is stopping) has no end to report to the
  // client. Its diagnostics are closed all the same, and the log says where it was.
  yield* Scope.addFinalizer(
    input.scope,
    Effect.suspend(() =>
      Option.match(session.turn, {
        onNone: () => Effect.void,
        onSome: (turn) =>
          TurnTrace.end(turn.trace, { outcome: "abandoned", endedBy: "session_closed", runs: turn.runs }).pipe(
            Effect.flatMap(Option.match({
              onNone: () => Effect.void,
              onSome: (summary) =>
                Effect.logInfo("The turn was still open when its session closed").pipe(
                  Effect.annotateLogs({
                    session: session.id,
                    turn: turn.clientMessageId,
                    elapsed: TurnTrace.elapsed(summary),
                    ...TurnTrace.annotations(summary)
                  })
                )
            }))
          )
      })
    )
  )
  return session
})
