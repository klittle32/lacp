/**
 * An in-memory Letta Code App Server connection for tests.
 *
 * Commands are recorded and answered by overridable handlers; tests push
 * runtime frames (stream deltas, approvals, turn ends) with `emit`.
 */
import {
  Array as Arr,
  Deferred,
  Effect,
  Number,
  Option,
  pipe,
  Predicate,
  PubSub,
  Ref,
  Schema,
  String as Str
} from "effect"
import type { LettaConnection, Reply } from "../../src/letta/AppServer.ts"
import { LettaRequestFailed } from "../../src/letta/Errors.ts"
import * as FrameRouter from "../../src/letta/FrameRouter.ts"
import { type Command, FrameHeader } from "../../src/letta/Protocol.ts"

/** Answers a command: with a response, or with an Effect producing one (e.g. one that never ends). */
export type Handler = (command: Command) => Effect.Effect<unknown> | Record<string, unknown>

export interface FakeLetta {
  readonly connection: LettaConnection
  /** Stands in for `letta <args>` (`model list` and `model set`). */
  readonly cli: (args: ReadonlyArray<string>) => Effect.Effect<string, LettaRequestFailed>
  /** Stands in for restarting the App Server: counted, and the connection stays as it is. */
  readonly restart: Effect.Effect<void>
  /** How many times the App Server was restarted. */
  readonly restarts: Ref.Ref<number>
  /** Every `letta` subcommand run, in order. */
  readonly cliCalls: Ref.Ref<ReadonlyArray<ReadonlyArray<string>>>
  /** Every command sent or called, in order. */
  readonly commands: Ref.Ref<ReadonlyArray<Command>>
  /** Publishes a frame to subscribers. */
  emit(frame: Record<string, unknown>): Effect.Effect<void>
  /** Overrides the response to a command type. */
  on(type: Command["type"], handler: Handler): Effect.Effect<void>
  /** Answers a command type as usual again. */
  off(type: Command["type"]): Effect.Effect<void>
  /**
   * Holds commands of `type` back until the gate opens, then answers them as
   * usual. `entered` completes once one has arrived.
   */
  gate(type: Command["type"]): Effect.Effect<Gate>
  /** How many runtimes follow Letta's frames right now. */
  readonly runtimes: Effect.Effect<number>
  /** Waits until a command matching `predicate` has been sent. */
  waitFor(predicate: (command: Command) => boolean): Effect.Effect<Command>
  /** The conversation `runtime_start` created last (sessions get one with their first prompt). */
  readonly conversation: Effect.Effect<string>
  /**
   * Gives a conversation stored messages, oldest first: `conversation_messages_list`
   * returns them, paged by `limit` and `before` as Letta Code's local backend
   * pages, `conversation_retrieve` lists their ids, and `conversation_fork`
   * copies them.
   */
  store(conversationId: string, rows: ReadonlyArray<Record<string, unknown>>): Effect.Effect<void>
  /**
   * Makes the fake drop answers as Letta Code drops those over 4 MiB: a
   * `call` whose answer is over `bytes` of JSON is never answered, and nothing
   * says so.
   */
  limitFrames(bytes: number): Effect.Effect<void>
  /** A conversation's stored messages, oldest first. */
  stored(conversationId: string): Effect.Effect<ReadonlyArray<Record<string, unknown>>>
  /** Every `conversation_fork` answered so far: the source and the new conversation. */
  readonly forks: Effect.Effect<ReadonlyArray<Fork>>
}

export interface Fork {
  readonly from: string
  readonly id: string
}

export interface Gate {
  readonly entered: Effect.Effect<void>
  readonly open: Effect.Effect<void>
}

export const AGENT_ID = "agent-test"
export const MODEL = "anthropic/claude-sonnet-4-5"
/** A model without effort presets: its levels come from `letta model list`. */
export const BYOK_MODEL = "openai/gpt-5"

const preset = (effort: string) => ({
  id: `sonnet-${effort}`,
  handle: MODEL,
  label: "Claude Sonnet",
  description: "Balanced",
  updateArgs: { reasoning_effort: effort, context_window: 200_000 }
})

interface FakeModelEntry {
  readonly id: string
  readonly handle: string
  readonly label: string
  readonly description: string | null
  readonly updateArgs?: { readonly reasoning_effort: string; readonly context_window: number }
}

/** `list_models`: Sonnet as three effort presets, GPT-5 as one entry. */
export const MODEL_ENTRIES: ReadonlyArray<FakeModelEntry> = [
  preset("low"),
  preset("medium"),
  preset("high"),
  { id: BYOK_MODEL, handle: BYOK_MODEL, label: "GPT-5", description: null }
]

/** `letta model list`. */
export const MODEL_LIST = [
  ...Arr.map(["low", "medium", "high"], (effort) => ({
    id: `sonnet-${effort}`,
    handle: MODEL,
    label: "Claude Sonnet",
    context_window_limit: 200_000,
    reasoning_levels: ["low", "medium", "high"]
  })),
  {
    id: BYOK_MODEL,
    handle: BYOK_MODEL,
    label: "GPT-5",
    context_window_limit: 400_000,
    reasoning_levels: ["minimal", "low", "medium", "high"]
  }
]

export const runtime = (conversationId: string) => ({ agent_id: AGENT_ID, conversation_id: conversationId })

const envelope = (conversationId: string, n: number) => ({
  runtime: runtime(conversationId),
  event_seq: n,
  emitted_at: "2026-10-16T00:00:00.000Z",
  idempotency_key: `k-${n}`
})

export const deviceStatus = (conversationId: string, overrides: Record<string, unknown> = {}) => ({
  type: "update_device_status",
  ...envelope(conversationId, 0),
  device_status: {
    current_permission_mode: "standard",
    current_working_directory: "/work",
    supported_commands: ["compact", "init", "upgrade-letta-code"],
    mod_commands: [{ id: "plan", description: "Toggle plan mode", args: "<on|off>" }],
    ...overrides
  }
})

export const delta = (conversationId: string, payload: Record<string, unknown>) => ({
  type: "stream_delta",
  ...envelope(conversationId, 1),
  delta: payload
})

/** `update_subagent_state`: the conversation's subagents (background and reporting back unless said otherwise). */
export const subagents = (
  conversationId: string,
  list: ReadonlyArray<
    { readonly id: string; readonly status: string; readonly background?: boolean; readonly silent?: boolean }
  >
) => ({
  type: "update_subagent_state",
  ...envelope(conversationId, 3),
  subagents: Arr.map(list, (a) => ({
    subagent_id: a.id,
    status: a.status,
    is_background: a.background ?? true,
    silent: a.silent ?? false
  }))
})

/** `update_queue` with items of the given kinds waiting. */
export const queue = (conversationId: string, kinds: ReadonlyArray<string>) => ({
  type: "update_queue",
  ...envelope(conversationId, 4),
  queue: Arr.map(kinds, (kind, i) => ({ id: `q-${i}`, kind })),
  removed: []
})

export const turnFinished = (conversationId: string, stopReason = "end_turn", extra: Record<string, unknown> = {}) => ({
  type: "turn_finished",
  ...envelope(conversationId, 2),
  turn_id: "turn-1",
  stop_reason: stopReason,
  ...extra
})

/**
 * A frame captured from a real Letta Code (`npm run capture:frames`, see
 * docs/development/capturing-frames.md), addressed to `conversationId` so the
 * session under test receives it: `fake.emit(Fake.captured(conversation, frame))`.
 */
export const captured = (conversationId: string, frame: unknown): Record<string, unknown> => {
  const record = Predicate.isObject(frame) ? frame : {}
  const scope = record["runtime"]
  return {
    ...record,
    ...(Predicate.isObject(scope) ? { runtime: { ...scope, conversation_id: conversationId } } : {}),
    ...(Predicate.isString(record["conversation_id"]) ? { conversation_id: conversationId } : {})
  }
}

export const make = Effect.gen(function*() {
  const frames = yield* FrameRouter.make
  const runtimes = yield* Ref.make(0)
  const commands = yield* Ref.make<ReadonlyArray<Command>>([])
  const sent = yield* PubSub.unbounded<Command>()
  const conversations = { next: 1, created: new Array<string>() }
  /** Model settings per conversation, as Letta would store them. */
  const settings = new Map<string, Record<string, unknown>>()
  const settingsOf = (id: string) => settings.get(id) ?? { reasoning_effort: "medium", context_window_limit: 200_000 }
  const cliCalls = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
  const restarts = yield* Ref.make(0)
  /** Stored messages per conversation, oldest first, for the conversations a test gave some. */
  const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>()
  const forks = new Array<Fork>()
  const frames_ = { limit: Option.none<number>() }
  const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

  const emit = (frame: Record<string, unknown>) =>
    Schema.decodeUnknownEffect(FrameHeader)(frame).pipe(
      Effect.orDie,
      Effect.flatMap((header) => frames.publish({ header, raw: frame })),
      Effect.asVoid
    )

  const handlers = new Map<string, Handler>()
  const defaults: Record<string, Handler> = {
    app_server_info: () => ({ success: true, backend: "local", letta_code_version: "0.34.15", protocol_version: 1 }),
    runtime_start: (command) => {
      const c = command as Extract<Command, { type: "runtime_start" }>
      const id = c.conversation_id ?? `conv-${conversations.next++}`
      if (c.conversation_id === undefined) conversations.created.push(id)
      return {
        success: true,
        runtime: { agent_id: c.agent_id, conversation_id: id },
        agent: { id: c.agent_id, name: "Test", model: MODEL, llm_config: { model: "claude", context_window: 200_000 } },
        conversation: {
          id,
          agent_id: c.agent_id,
          summary: c.conversation_id === undefined ? null : "Earlier work",
          model: MODEL,
          model_settings: settingsOf(id)
        },
        created: { agent: false, conversation: c.conversation_id === undefined }
      }
    },
    input: () => ({ success: true, accepted: true, disposition: "started" }),
    list_models: () => ({ success: true, entries: MODEL_ENTRIES }),
    update_model: (command) => {
      const c = command as Extract<Command, { type: "update_model" }>
      const entry = pipe(
        MODEL_ENTRIES,
        Arr.findFirst((e) => e.id === c.payload.model_id),
        Option.getOrUndefined
      )
      const handle = entry?.handle ?? c.payload.model_handle
      const applied = {
        reasoning_effort: entry?.updateArgs?.reasoning_effort ?? c.payload.reasoning_effort ?? "medium",
        context_window_limit: entry?.updateArgs?.context_window ?? (handle === BYOK_MODEL ? 400_000 : 200_000)
      }
      settings.set(c.runtime.conversation_id, applied)
      return { success: true, model_id: entry?.id ?? null, model_handle: handle, model_settings: applied }
    },
    agent_retrieve: (command) => ({
      success: true,
      agent: {
        id: (command as Extract<Command, { type: "agent_retrieve" }>).agent_id,
        name: "Test",
        model: MODEL,
        model_settings: { reasoning_effort: "medium", context_window_limit: 200_000 },
        llm_config: { model: "claude", context_window: 200_000 }
      }
    }),
    conversation_retrieve: (command) => {
      const id = (command as Extract<Command, { type: "conversation_retrieve" }>).conversation_id
      return id === "missing"
        ? { success: false, conversation: null, error: "not found" }
        : {
          success: true,
          conversation: {
            id,
            agent_id: AGENT_ID,
            summary: "Earlier work",
            model_settings: settingsOf(id),
            // As the local backend lists them: one id per message, also when it is stored as several rows.
            in_context_message_ids: pipe(
              rows.get(id) ?? [],
              Arr.map((row) => Str.split(String(row["id"]), ":")[0]),
              Arr.dedupe
            )
          }
        }
    },
    conversation_update: (command) => {
      const c = command as Extract<Command, { type: "conversation_update" }>
      const modelSettings = c.body["model_settings"]
      if (modelSettings !== undefined) settings.set(c.conversation_id, modelSettings as Record<string, unknown>)
      return {
        success: true,
        conversation: { id: c.conversation_id, agent_id: AGENT_ID, model_settings: settingsOf(c.conversation_id) }
      }
    },
    conversation_messages_list: (command) => {
      const c = command as Extract<Command, { type: "conversation_messages_list" }>
      const all = rows.get(c.conversation_id) ?? []
      const before = c.query?.["before"]
      const limit = c.query?.["limit"]
      // As Letta Code 0.34.98's local backend: a cursor that is no row's id is ignored.
      const older = pipe(
        Arr.findFirstIndex(all, (row) => row["id"] === before),
        Option.match({ onNone: () => all, onSome: (index) => all.slice(0, index) })
      )
      const messages = Arr.take(Arr.reverse(older), Predicate.isNumber(limit) ? limit : 50)
      return {
        success: true,
        messages,
        has_more: older.length > messages.length,
        next_before: messages.at(-1)?.["id"] ?? null
      }
    },
    // As Letta Code 0.34.98 forks: a new conversation on the same agent with the source's model
    // settings. Every copied row gets a new id, a user row keeps its `otid`, and the new
    // conversation's record does not name its source.
    conversation_fork: (command) => {
      const from = (command as Extract<Command, { type: "conversation_fork" }>).conversation_id
      if (from === "missing") return { success: false, error: `Conversation ${from} not found` }
      const id = `conv-${conversations.next++}`
      forks.push({ from, id })
      if (settings.has(from)) settings.set(id, settingsOf(from))
      const copied = rows.get(from)
      if (copied !== undefined) {
        rows.set(id, Arr.map(copied, (row, index) => ({ ...row, id: `${id}-row-${index + 1}` })))
      }
      return { success: true, conversation: { id, agent_id: AGENT_ID } }
    },
    conversation_list: () => ({
      success: true,
      conversations: [
        { id: "conv-a", agent_id: AGENT_ID, summary: "Fix the build", last_message_at: "2026-10-15T10:00:00Z" },
        { id: "conv-b", agent_id: AGENT_ID, summary: null, last_message_at: "2026-10-14T10:00:00Z" }
      ]
    }),
    get_cwd_map: () => ({
      success: true,
      cwd_map: { "conversation:conv-a": "/work" },
      boot_working_directory: "/work"
    }),
    abort_message: () => ({ success: true, aborted: true }),
    execute_command: () => ({ success: true, output: "Compacted." }),
    runtime_external_tools_update: () => ({ success: true })
  }

  const respond = (command: Command): Effect.Effect<unknown> | Record<string, unknown> => {
    const handler = handlers.get(command.type) ?? defaults[command.type]
    return handler === undefined ? { success: false, error: `unhandled ${command.type}` } : handler(command)
  }

  const record = (command: Command) =>
    Ref.update(commands, (all) => [...all, command]).pipe(Effect.andThen(PubSub.publish(sent, command)))

  const connection: LettaConnection = {
    generation: 1,
    info: {
      success: true,
      backend: "local",
      letta_code_version: "0.34.15",
      protocol_version: 1,
      capabilities: { runtime_external_tools_update: true }
    },
    call: <A extends Reply, I>(make: (requestId: string) => Command, response: Schema.Codec<A, I>) =>
      Effect.gen(function*() {
        const command = make("req")
        yield* record(command)
        const answer = respond(command)
        const raw = Effect.isEffect(answer) ? yield* answer : answer
        if (Option.isSome(frames_.limit) && (yield* Effect.orDie(encodeJson(raw))).length > frames_.limit.value) {
          return yield* Effect.never
        }
        // runtime_start replays state before responding (wait_for_replay).
        if (command.type === "runtime_start") {
          const started = raw as { runtime: { conversation_id: string } | null }
          if (started.runtime !== null) yield* emit(deviceStatus(started.runtime.conversation_id))
        }
        const decoded = yield* Schema.decodeUnknownEffect(response)(raw).pipe(
          Effect.mapError((e) =>
            new LettaRequestFailed({ command: command.type, reason: "InvalidResponse", message: e.message })
          )
        )
        if (decoded.success === false) {
          return yield* new LettaRequestFailed({
            command: command.type,
            reason: "Rejected",
            message: decoded.error ?? "failed"
          })
        }
        return decoded
      }),
    send: (command) => record(command),
    subscribe: frames.subscribe,
    watchRuntime: Effect.acquireRelease(
      Ref.update(runtimes, Number.increment),
      () => Ref.update(runtimes, Number.decrement)
    ).pipe(Effect.andThen(frames.watch)),
    isAlive: Effect.succeed(true),
    closed: Effect.never
  }

  const waitFor = (predicate: (command: Command) => boolean) =>
    Effect.gen(function*() {
      const subscription = yield* PubSub.subscribe(sent)
      const existing = pipe(yield* Ref.get(commands), Arr.findFirst(predicate), Option.getOrUndefined)
      if (existing !== undefined) return existing
      while (true) {
        const next = yield* PubSub.take(subscription)
        if (predicate(next)) return next
      }
    }).pipe(Effect.scoped)

  const cli = (args: ReadonlyArray<string>) =>
    Ref.update(cliCalls, (all) => [...all, args]).pipe(
      Effect.andThen(Effect.suspend(() => {
        if (args[0] === "model" && args[1] === "list") {
          return Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(MODEL_LIST).pipe(Effect.orDie)
        }
        const flag = (name: string) => args[args.indexOf(name) + 1]
        if (args[0] === "model" && args[1] === "set") {
          const conversation = flag("--conversation") ?? ""
          settings.set(conversation, { ...settingsOf(conversation), reasoning_effort: flag("--reasoning") })
          return Effect.succeed("{}")
        }
        return Effect.fail(
          new LettaRequestFailed({ command: Arr.join(args, " "), reason: "CliFailure", message: "unsupported" })
        )
      }))
    )

  const fake: FakeLetta = {
    connection,
    cli,
    restart: Ref.update(restarts, Number.increment),
    restarts,
    cliCalls,
    commands,
    emit,
    on: (type, handler) => Effect.sync(() => handlers.set(type, handler)),
    off: (type) => Effect.sync(() => void handlers.delete(type)),
    gate: (type) =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const open = yield* Deferred.make<void>()
        const usual = handlers.get(type) ?? defaults[type]
        handlers.set(type, (command) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(open)),
            Effect.andThen(Effect.suspend(() => {
              const answer = usual === undefined ? { success: false, error: `unhandled ${type}` } : usual(command)
              return Effect.isEffect(answer) ? answer : Effect.succeed(answer)
            }))
          ))
        return { entered: Deferred.await(entered), open: Deferred.succeed(open, undefined).pipe(Effect.asVoid) }
      }),
    runtimes: Ref.get(runtimes),
    waitFor,
    conversation: Effect.suspend(() => {
      const last = conversations.created.at(-1)
      return last === undefined ? Effect.die("no conversation has been created") : Effect.succeed(last)
    }),
    store: (conversationId, stored) => Effect.sync(() => void rows.set(conversationId, stored)),
    limitFrames: (bytes) =>
      Effect.sync(() => {
        frames_.limit = Option.some(bytes)
      }),
    stored: (conversationId) => Effect.sync(() => rows.get(conversationId) ?? []),
    forks: Effect.sync(() => [...forks])
  }
  return fake
})
