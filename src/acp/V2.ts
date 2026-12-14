/**
 * ACP protocol version 2 (draft, schema 2.0.0-alpha.9): the subset of the
 * wire surface this agent implements or calls.
 *
 * v2 replaces the turn-scoped `session/prompt` response with an insertion
 * receipt plus `state_update` notifications, makes `tool_call_update` an
 * upsert, and turns capability booleans into `{}` markers.
 */
import { Option, Predicate, Schema } from "effect"
import * as ClientProfile from "../domain/ClientProfile.ts"
import { notification, request } from "../jsonrpc/Method.ts"
import { opt, optNull } from "../SchemaUtil.ts"
import {
  AvailableCommandInput,
  ContentBlock,
  EmptyResponse,
  EnvVariable,
  Implementation,
  ListSessionsRequest,
  ListSessionsResponse,
  Meta,
  PermissionOption,
  PlanEntryPriority,
  RequestPermissionResponse,
  SessionIdParams,
  ToolCallLocation,
  ToolKind,
  UsageCost
} from "./Content.ts"

export const PROTOCOL_VERSION = 2

const Marker = optNull(Schema.Struct({ _meta: Meta }))

// ---------------------------------------------------------------------------
// initialize / auth
// ---------------------------------------------------------------------------

export const ClientCapabilities = Schema.Struct({
  auth: optNull(Schema.Struct({ terminal: Marker, _meta: Meta })),
  elicitation: optNull(Schema.Struct({ form: Marker, url: Marker, _meta: Meta })),
  _meta: Meta
})
export type ClientCapabilities = typeof ClientCapabilities.Type

export const InitializeRequest = Schema.Struct({
  protocolVersion: Schema.Int,
  info: Implementation,
  capabilities: opt(ClientCapabilities),
  _meta: Meta
})
export type InitializeRequest = typeof InitializeRequest.Type

/**
 * The profile of the client that sent a v2 `initialize`. Capabilities are
 * `{}` markers, and the draft needs none for `notice` updates.
 */
export const clientProfile = (request: InitializeRequest): ClientProfile.ClientProfile => {
  const capabilities = request.capabilities ?? {}
  return ClientProfile.make({
    protocolVersion: PROTOCOL_VERSION,
    client: Option.some({ name: request.info.name, version: request.info.version }),
    capabilities: {
      terminalAuth: Predicate.isNotNullish(capabilities.auth?.terminal),
      notices: true,
      elicitation: {
        form: Predicate.isNotNullish(capabilities.elicitation?.form),
        url: Predicate.isNotNullish(capabilities.elicitation?.url)
      }
    }
  })
}

export const AgentCapabilities = Schema.Struct({
  session: optNull(Schema.Struct({
    prompt: optNull(Schema.Struct({ image: Marker, audio: Marker, embeddedContext: Marker, _meta: Meta })),
    mcp: optNull(Schema.Struct({ stdio: Marker, http: Marker, _meta: Meta })),
    delete: Marker,
    fork: Marker,
    additionalDirectories: Marker,
    _meta: Meta
  })),
  auth: optNull(Schema.Struct({ status: Marker, _meta: Meta })),
  _meta: Meta
})
export type AgentCapabilities = typeof AgentCapabilities.Type

export const AuthMethod = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("terminal"),
    methodId: Schema.String,
    name: Schema.String,
    description: optNull(Schema.String),
    args: opt(Schema.Array(Schema.String)),
    env: opt(Schema.Array(EnvVariable)),
    _meta: Meta
  }),
  Schema.Struct({
    type: Schema.Literal("agent"),
    methodId: Schema.String,
    name: Schema.String,
    description: optNull(Schema.String),
    _meta: Meta
  })
])

export const InitializeResponse = Schema.Struct({
  protocolVersion: Schema.Int,
  info: Implementation,
  capabilities: opt(AgentCapabilities),
  authMethods: opt(Schema.Array(AuthMethod)),
  _meta: Meta
})

export const Initialize = request("initialize", InitializeRequest, InitializeResponse)

export const Login = request("auth/login", Schema.Struct({ methodId: Schema.String, _meta: Meta }), EmptyResponse)
export const Logout = request("auth/logout", Schema.Struct({ _meta: Meta }), EmptyResponse)

/** Whether the user needs to sign in before a session can start. */
export const AuthState = Schema.Literals(["authenticated", "unauthenticated", "not_required", "unknown"])

/** A credential the agent has configured. Display only: no field may hold a secret. */
export const AuthAccount = Schema.Struct({
  label: Schema.String,
  description: optNull(Schema.String),
  active: optNull(Schema.Boolean),
  name: optNull(Schema.String),
  email: optNull(Schema.String),
  organization: optNull(Schema.String),
  _meta: Meta
})

/** The whole authentication status: the `auth/status` response, and each `auth/status_update`. */
export const AuthStatusSnapshot = Schema.Struct({
  state: AuthState,
  accounts: opt(Schema.Array(AuthAccount)),
  _meta: Meta
})
export type AuthStatusSnapshot = typeof AuthStatusSnapshot.Type

export const AuthStatus = request("auth/status", Schema.Struct({ _meta: Meta }), AuthStatusSnapshot)
export const AuthStatusUpdate = notification("auth/status_update", AuthStatusSnapshot)

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Entries are decoded one by one (see {@link McpServer}) so one bad entry cannot reject the session. */
const McpServers = Schema.Array(Schema.Unknown)

const NameValue = Schema.Struct({ name: Schema.String, value: Schema.String })

export const McpServer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stdio"),
    name: Schema.String,
    command: Schema.String,
    args: opt(Schema.Array(Schema.String)),
    env: opt(Schema.Array(NameValue))
  }),
  Schema.Struct({
    type: Schema.Literal("http"),
    name: Schema.String,
    url: Schema.String,
    headers: opt(Schema.Array(NameValue))
  })
])

export const SelectOption = Schema.Struct({
  value: Schema.String,
  name: Schema.String,
  description: optNull(Schema.String),
  _meta: Meta
})

export const SessionConfigOption = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("select"),
    configId: Schema.String,
    name: Schema.String,
    description: optNull(Schema.String),
    category: optNull(Schema.String),
    currentValue: Schema.String,
    options: Schema.Array(SelectOption),
    _meta: Meta
  }),
  Schema.Struct({
    type: Schema.Literal("boolean"),
    configId: Schema.String,
    name: Schema.String,
    description: optNull(Schema.String),
    category: optNull(Schema.String),
    currentValue: Schema.Boolean,
    _meta: Meta
  })
])
export type SessionConfigOption = typeof SessionConfigOption.Type

/** A slash command. `type` is required since 2.0.0-alpha.10: a client drops an entry without it. */
export const AvailableCommand = Schema.Struct({
  type: Schema.Literal("command"),
  name: Schema.String,
  description: Schema.String,
  input: optNull(Schema.Struct({ type: Schema.Literal("text"), ...AvailableCommandInput.fields })),
  _meta: Meta
})

export const NewSessionRequest = Schema.Struct({
  cwd: Schema.String,
  /** `null` reads as omitted (`x-deserialize-default-on-null` in the schema): no additional roots. */
  additionalDirectories: optNull(Schema.Array(Schema.String)),
  mcpServers: opt(McpServers),
  _meta: Meta
})

export const NewSessionResponse = Schema.Struct({
  sessionId: Schema.String,
  configOptions: opt(Schema.Array(SessionConfigOption)),
  availableCommands: opt(Schema.Array(AvailableCommand)),
  _meta: Meta
})

export const NewSession = request("session/new", NewSessionRequest, NewSessionResponse)

export const ReplayFrom = Schema.Struct({ type: Schema.String, _meta: Meta })

export const ResumeSessionRequest = Schema.Struct({
  sessionId: Schema.String,
  cwd: Schema.String,
  /** `null` reads as omitted (`x-deserialize-default-on-null` in the schema): no additional roots. */
  additionalDirectories: optNull(Schema.Array(Schema.String)),
  mcpServers: opt(McpServers),
  replayFrom: optNull(ReplayFrom),
  _meta: Meta
})

export const ResumeSessionResponse = Schema.Struct({
  configOptions: opt(Schema.Array(SessionConfigOption)),
  availableCommands: opt(Schema.Array(AvailableCommand)),
  _meta: Meta
})

export const ResumeSession = request("session/resume", ResumeSessionRequest, ResumeSessionResponse)
export const ListSessions = request("session/list", ListSessionsRequest, ListSessionsResponse)
export const CloseSession = request("session/close", SessionIdParams, EmptyResponse)
/** Served only when `session.delete` is advertised (`AcpServer.ts`). */
export const DeleteSession = request("session/delete", SessionIdParams, EmptyResponse)

/**
 * `session/fork` (unstable in beta.7). The request is read leniently, so that
 * T3 Code's alpha.3 shape (`sessionId`, `cwd`, `mcpServers`, optional
 * `additionalDirectories`) and beta.7's both decode: the two differ only in
 * optional fields. `systemPrompt` and `configOptions` belong to capabilities
 * lacp does not advertise and are not read.
 *
 * A cut point is decoded as anything at all, only to be refused: lacp forks
 * the head and announces no cursors, so no `cursorId` is valid (`-32602`).
 * {@link forkCutPoint} also covers the fields another draft might carry one
 * in, so a request for an earlier point is never served as a head fork.
 */
export const ForkSessionRequest = Schema.Struct({
  sessionId: Schema.String,
  cwd: Schema.String,
  additionalDirectories: optNull(Schema.Array(Schema.String)),
  mcpServers: optNull(McpServers),
  cursorId: optNull(Schema.Unknown),
  cursor: optNull(Schema.Unknown),
  messageId: optNull(Schema.Unknown),
  position: optNull(Schema.Unknown),
  _meta: Meta
})

/** The field of a fork request that asks for a point before the head, if any. Omitted and `null` ask for none. */
export const forkCutPoint = (request: typeof ForkSessionRequest.Type): Option.Option<string> =>
  Predicate.isNotNullish(request.cursorId)
    ? Option.some("cursorId")
    : Predicate.isNotNullish(request.cursor)
    ? Option.some("cursor")
    : Predicate.isNotNullish(request.messageId)
    ? Option.some("messageId")
    : Predicate.isNotNullish(request.position)
    ? Option.some("position")
    : Option.none()

/** The new session is live on the response, which carries none of the copied history. */
export const ForkSessionResponse = Schema.Struct({
  sessionId: Schema.String,
  configOptions: opt(Schema.Array(SessionConfigOption)),
  availableCommands: opt(Schema.Array(AvailableCommand)),
  _meta: Meta
})

/** Served only when `session.fork` is advertised (`AcpServer.ts`). */
export const ForkSession = request("session/fork", ForkSessionRequest, ForkSessionResponse)

export const SetSessionConfigOption = request(
  "session/set_config_option",
  Schema.Struct({
    sessionId: Schema.String,
    configId: Schema.String,
    type: Schema.String,
    value: Schema.Union([Schema.String, Schema.Boolean]),
    _meta: Meta
  }),
  Schema.Struct({ configOptions: Schema.Array(SessionConfigOption), _meta: Meta })
)

/**
 * Identifies one prompt submission across attempts: 1 to 255 characters,
 * scoped to the request's session. Any other value is invalid params, never
 * "no key".
 */
export const IdempotencyKey = Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(255))

export const Prompt = request(
  "session/prompt",
  Schema.Struct({
    sessionId: Schema.String,
    prompt: Schema.Array(ContentBlock),
    idempotencyKey: optNull(IdempotencyKey),
    _meta: Meta
  }),
  Schema.Struct({ messageId: Schema.String, _meta: Meta })
)

export const Cancel = notification("session/cancel", SessionIdParams)

// ---------------------------------------------------------------------------
// session/update (agent -> client)
// ---------------------------------------------------------------------------

export const ToolCallStatus = Schema.Literals(["pending", "in_progress", "completed", "failed", "cancelled"])
export type ToolCallStatus = typeof ToolCallStatus.Type

export const CompactionStatus = Schema.Literals(["in_progress", "completed", "failed", "cancelled"])
export type CompactionStatus = typeof CompactionStatus.Type

export const DiffChange = Schema.Union([
  Schema.Struct({
    operation: Schema.Literals(["add", "delete", "modify"]),
    path: Schema.String,
    fileType: optNull(Schema.String),
    mimeType: optNull(Schema.String),
    _meta: Meta
  }),
  Schema.Struct({
    operation: Schema.Literals(["move", "copy"]),
    oldPath: Schema.String,
    path: Schema.String,
    fileType: optNull(Schema.String),
    mimeType: optNull(Schema.String),
    _meta: Meta
  })
])
export type DiffChange = typeof DiffChange.Type

export const ToolCallContent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("content"), content: ContentBlock, _meta: Meta }),
  Schema.Struct({
    type: Schema.Literal("diff"),
    changes: Schema.Array(DiffChange),
    patch: optNull(Schema.Struct({ format: Schema.String, text: Schema.String })),
    _meta: Meta
  }),
  Schema.Struct({ type: Schema.Literal("terminal"), terminalId: Schema.String, _meta: Meta })
])
export type ToolCallContent = typeof ToolCallContent.Type

export const ToolCallUpdateFields = {
  toolCallId: Schema.String,
  name: optNull(Schema.String),
  title: optNull(Schema.String),
  kind: optNull(ToolKind),
  status: optNull(ToolCallStatus),
  content: optNull(Schema.Array(ToolCallContent)),
  locations: optNull(Schema.Array(ToolCallLocation)),
  rawInput: opt(Schema.Unknown),
  rawOutput: opt(Schema.Unknown),
  _meta: Meta
}

export const ToolCallUpdate = Schema.Struct(ToolCallUpdateFields)
export type ToolCallUpdate = typeof ToolCallUpdate.Type

export const ErrorDetails = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  data: opt(Schema.Unknown)
})

export const StopReason = Schema.Literals([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error"
])
export type StopReason = typeof StopReason.Type

export const PlanEntry = Schema.Struct({
  content: Schema.String,
  priority: PlanEntryPriority,
  status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"]),
  _meta: Meta
})

const chunk = <L extends string>(tag: L) =>
  Schema.Struct({ sessionUpdate: Schema.Literal(tag), messageId: Schema.String, content: ContentBlock, _meta: Meta })

const upsert = <L extends string>(tag: L) =>
  Schema.Struct({
    sessionUpdate: Schema.Literal(tag),
    messageId: Schema.String,
    content: optNull(Schema.Array(ContentBlock)),
    _meta: Meta
  })

export const SessionUpdate = Schema.Union([
  chunk("user_message_chunk"),
  chunk("agent_message_chunk"),
  chunk("agent_thought_chunk"),
  upsert("user_message"),
  upsert("agent_message"),
  upsert("agent_thought"),
  Schema.Struct({
    sessionUpdate: Schema.Literal("state_update"),
    state: Schema.Literals(["running", "requires_action"]),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("state_update"),
    state: Schema.Literal("idle"),
    stopReason: optNull(StopReason),
    error: optNull(ErrorDetails),
    _meta: Meta
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("tool_call_update"), ...ToolCallUpdateFields }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("tool_call_content_chunk"),
    toolCallId: Schema.String,
    content: ToolCallContent,
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("terminal_update"),
    terminalId: Schema.String,
    command: optNull(Schema.String),
    cwd: optNull(Schema.String),
    output: optNull(Schema.Struct({ data: Schema.String })),
    exitStatus: optNull(Schema.Struct({ exitCode: optNull(Schema.Int), signal: optNull(Schema.String) })),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("plan_update"),
    plan: Schema.Struct({
      type: Schema.Literal("items"),
      planId: Schema.String,
      entries: Schema.Array(PlanEntry),
      _meta: Meta
    }),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("available_commands_update"),
    availableCommands: Schema.Array(AvailableCommand),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("config_option_update"),
    configOptions: Schema.Array(SessionConfigOption),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("session_info_update"),
    title: optNull(Schema.String),
    updatedAt: optNull(Schema.String),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("usage_update"),
    used: Schema.Int,
    size: Schema.Int,
    cost: optNull(UsageCost),
    _meta: Meta
  }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("notice"),
    severity: Schema.String,
    title: Schema.String,
    description: optNull(Schema.String),
    _meta: Meta
  }),
  /**
   * A context compaction, upserted by `compactionId`. The schema makes
   * `status` a patch field, but lacp sends it on every update: T3 Code's
   * decoder (ACP v2 alpha.3) requires it.
   */
  Schema.Struct({
    sessionUpdate: Schema.Literal("compaction_update"),
    compactionId: Schema.String,
    status: optNull(CompactionStatus),
    summary: optNull(Schema.Array(ContentBlock)),
    error: optNull(Schema.String),
    _meta: Meta
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("replay_complete"), _meta: Meta })
])
export type SessionUpdate = typeof SessionUpdate.Type

export const Update = notification(
  "session/update",
  Schema.Struct({ sessionId: Schema.String, update: SessionUpdate, _meta: Meta })
)

export const RequestPermission = request(
  "session/request_permission",
  Schema.Struct({
    sessionId: Schema.String,
    title: Schema.String,
    description: optNull(Schema.String),
    subject: optNull(Schema.Union([
      Schema.Struct({ type: Schema.Literal("tool_call"), toolCall: ToolCallUpdate, _meta: Meta }),
      Schema.Struct({
        type: Schema.Literal("command"),
        command: Schema.String,
        cwd: Schema.String,
        toolCallId: optNull(Schema.String),
        terminalId: optNull(Schema.String),
        _meta: Meta
      })
    ])),
    options: Schema.Array(PermissionOption),
    _meta: Meta
  }),
  RequestPermissionResponse
)

// ---------------------------------------------------------------------------
// Elicitation
// ---------------------------------------------------------------------------

/** A choice with a label: `const` is the value the answer holds. */
const EnumOption = Schema.Struct({
  const: Schema.String,
  title: Schema.String,
  description: optNull(Schema.String)
})

/**
 * The form fields lacp sends, a subset of the schema's: one choice (a string
 * with titled `oneOf`), free text (a plain string), and several choices (an
 * array of titled `anyOf` items). All three are in the subset T3 Code renders;
 * one property it does not know makes it decline the whole form.
 */
export const ElicitationProperty = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    title: optNull(Schema.String),
    description: optNull(Schema.String),
    oneOf: opt(Schema.Array(EnumOption))
  }),
  Schema.Struct({
    type: Schema.Literal("array"),
    title: optNull(Schema.String),
    description: optNull(Schema.String),
    items: Schema.Struct({ anyOf: Schema.Array(EnumOption) }),
    maxItems: opt(Schema.Int)
  })
])
export type ElicitationProperty = typeof ElicitationProperty.Type

/**
 * `elicitation/create` as lacp sends it: a form, scoped to a session and the
 * tool call that asked. The schema's other scope (`requestId`) and its other
 * mode (`url`) are never sent, and neither key is ever present.
 */
export const CreateElicitationRequest = Schema.Struct({
  sessionId: Schema.String,
  toolCallId: optNull(Schema.String),
  mode: Schema.Literal("form"),
  message: Schema.String,
  requestedSchema: Schema.Struct({
    type: Schema.Literal("object"),
    title: optNull(Schema.String),
    description: optNull(Schema.String),
    properties: Schema.Record(Schema.String, ElicitationProperty),
    required: opt(Schema.Array(Schema.String))
  }),
  _meta: Meta
})
export type CreateElicitationRequest = typeof CreateElicitationRequest.Type

/**
 * The client's answer. `action` is open: one lacp does not know is handled as
 * `cancel`. `content` is checked against the form by the projector, so a
 * client's malformed content is an answer lacp turns down, not a failed request.
 */
export const CreateElicitationResponse = Schema.Struct({
  action: Schema.String,
  content: optNull(Schema.Unknown),
  _meta: Meta
})
export type CreateElicitationResponse = typeof CreateElicitationResponse.Type

export const CreateElicitation = request("elicitation/create", CreateElicitationRequest, CreateElicitationResponse)
