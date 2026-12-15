import { NodePath } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Option, Path, pipe, Ref } from "effect"
import { AGENT_NAME, AGENT_TITLE, VERSION } from "../src/Version.ts"
import {
  idle,
  initializeHybrid,
  initializeV1,
  isInput,
  sent,
  setupV1,
  setupV2,
  start,
  type TestClient,
  text,
  unanswered,
  type WireMessage
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import * as T3 from "./helpers/T3Settle.ts"

const agentInfo = { name: AGENT_NAME, title: AGENT_TITLE, version: VERSION }

describe("initialize", () => {
  it.live("negotiates v1 with a v1 client", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", initializeV1)
      assert.strictEqual(reply.result.protocolVersion, 1)
      assert.deepStrictEqual(reply.result.agentInfo, agentInfo)
      assert.strictEqual(reply.result.agentCapabilities.loadSession, true)
      assert.deepStrictEqual(reply.result.agentCapabilities.sessionCapabilities, { list: {}, resume: {}, close: {} })
      assert.deepStrictEqual(reply.result.authMethods, [])
    }))

  it.live("negotiates v2 with T3 Code's hybrid request and answers with `info`", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", initializeHybrid)
      assert.strictEqual(reply.result.protocolVersion, 2)
      assert.strictEqual(reply.result.info.name, "lacp")
      assert.deepStrictEqual(reply.result.capabilities, {
        auth: { status: {} },
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
          additionalDirectories: {},
          delete: {},
          fork: {}
        }
      })
      assert.isUndefined(reply.result.agentInfo)
    }))

  it.live("falls back to v1 when v2 is disabled", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make, { maxAcpVersion: 1 })
      const reply = yield* client.request("initialize", initializeHybrid)
      assert.strictEqual(reply.result.protocolVersion, 1)
      assert.isDefined(reply.result.agentInfo)
    }))

  it.live("rejects versions below 1 with -32022 and the supported list", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", { protocolVersion: 0, clientInfo: { name: "x", version: "0" } })
      assert.strictEqual(reply.error?.code, -32022)
      assert.deepStrictEqual(reply.error?.data, { requested: 0, supported: [1, 2] })
    }))

  it.live("offers terminal auth only to terminal-capable clients", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", {
        ...initializeV1,
        clientCapabilities: { ...initializeV1.clientCapabilities, auth: { terminal: true } }
      })
      assert.deepStrictEqual(reply.result.authMethods, [{
        type: "terminal",
        id: "letta-setup",
        name: "Sign in to Letta",
        description: "Runs `letta setup` in a terminal to sign in to Letta (once per machine).",
        args: ["setup"]
      }])
    }))

  it.live("guards the connection lifecycle", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      assert.strictEqual((yield* client.request("session/new", { cwd: "/work", mcpServers: [] })).error?.code, -32600)
      yield* client.request("initialize", initializeV1)
      assert.strictEqual((yield* client.request("initialize", initializeV1)).error?.code, -32600)
      assert.strictEqual((yield* client.request("session/fork", { sessionId: "x" })).error?.code, -32601)
      assert.strictEqual((yield* client.request("auth/login", { methodId: "x" })).error?.code, -32601)
    }))

  // Nothing is advertised as cancellable (#18, #19), so a client has no reason to send these.
  it.live("does not serve tool_call/cancel or terminal/cancel", () =>
    Effect.gen(function*() {
      const { client, sessionId } = yield* setupV2(yield* Fake.make)
      for (const [method, id] of [["tool_call/cancel", "toolCallId"], ["terminal/cancel", "terminalId"]] as const) {
        assert.strictEqual((yield* client.request(method, { sessionId, [id]: "call-1" })).error?.code, -32601)
      }
    }))
})

describe("ACP v1 sessions", () => {
  it.live("creates a session with modes, config options and commands", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, created, sessionId } = yield* setupV1(fake)
      assert.match(sessionId, /^lacp-[0-9a-f-]{36}$/)
      assert.strictEqual(created.result.modes.currentModeId, "unrestricted")
      const [model, effort, mode] = created.result.configOptions
      assert.strictEqual(effort.id, "reasoning_effort")
      assert.strictEqual(mode.id, "mode")
      assert.strictEqual(mode.category, "mode")
      assert.strictEqual(model.id, "model")
      assert.strictEqual(model.currentValue, Fake.MODEL)
      assert.deepStrictEqual(model.options.map((o: any) => o.value), [Fake.MODEL, "openai/gpt-5"])
      // Until the first prompt there is no runtime to report its commands, so the built-ins stand in.
      const builtins = yield* client.update((u) => u.sessionUpdate === "available_commands_update")
      assert.include(builtins.availableCommands.map((c: any) => c.name), "compact")
      // `type` on a command entry is v2's; v1 entries have none.
      assert.isTrue(builtins.availableCommands.every((c: any) => c.type === undefined))
      assert.isUndefined(
        pipe(
          yield* Ref.get(fake.commands),
          Arr.findFirst((c) => c.type === "runtime_start"),
          Option.getOrUndefined
        )
      )

      // The first prompt starts the conversation, whose runtime reports the commands it has.
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(Effect.forkChild)
      yield* fake.waitFor(isInput)
      const commands = yield* client.update((u) =>
        u.sessionUpdate === "available_commands_update" && u.availableCommands.some((c: any) => c.name === "plan")
      )
      assert.deepStrictEqual(commands.availableCommands.map((c: any) => c.name), ["compact", "init", "plan"])
      assert.deepStrictEqual(commands.availableCommands[2].input, { hint: "<on|off>" })
      const start = pipe(
        yield* Ref.get(fake.commands),
        Arr.findFirst((c) => c.type === "runtime_start"),
        Option.getOrUndefined
      ) as any
      assert.strictEqual(start.agent_id, Fake.AGENT_ID)
      assert.strictEqual(start.cwd, "/work")
      assert.deepStrictEqual(start.client_info, agentInfo)
    }))

  it.live("streams a turn and resolves session/prompt with the stop reason", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(
        Effect.forkChild
      )
      const input = (yield* fake.waitFor(isInput)) as any
      const conversation = yield* fake.conversation
      assert.strictEqual(input.payload.messages[0].content, "hello")
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "reasoning_message", id: "r1", otid: "o-r", reasoning: "Thinking" })
      )
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a1", otid: "o-a", content: "Hel" })
      )
      yield* fake.emit(
        Fake.delta(conversation, {
          message_type: "assistant_message",
          id: "a1",
          otid: "o-a",
          content: [{ type: "text", text: "lo" }]
        })
      )
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { usage: { context_tokens: 1234 } }))
      const reply = yield* Fiber.join(prompt)
      assert.deepStrictEqual(reply.result, { stopReason: "end_turn" })
      const updates = yield* client.updates
      const kinds = Arr.map(updates, (u) => u.sessionUpdate)
      assert.include(kinds, "agent_thought_chunk")
      assert.deepStrictEqual(
        pipe(
          updates,
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u) => [u.messageId, u.content.text])
        ),
        [["o-a", "Hel"], ["o-a", "lo"]]
      )
      assert.deepStrictEqual(
        pipe(updates, Arr.findFirst((u) => u.sessionUpdate === "usage_update"), Option.getOrUndefined),
        {
          sessionUpdate: "usage_update",
          used: 1234,
          size: 200_000
        }
      )
      assert.notInclude(kinds, "state_update")
      assert.notInclude(kinds, "user_message")
    }))

  it.live("reports a failed turn as a JSON-RPC error", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("hi") }).pipe(Effect.forkChild)
      yield* fake.waitFor(isInput)
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.turnFinished(conversation, "llm_api_error", { error: "Provider is not configured" }))
      const reply = yield* Fiber.join(prompt)
      assert.strictEqual(reply.error?.message, "Provider is not configured")
    }))

  it.live("cancels a turn: aborts in Letta and resolves with `cancelled`", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("long task") }).pipe(
        Effect.forkChild
      )
      yield* fake.waitFor(isInput)
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.delta(conversation, {
        message_type: "approval_request_message",
        id: "t",
        tool_call: { tool_call_id: "call-1", name: "Bash", arguments: "{\"command\":\"sleep 100\"}" }
      }))
      yield* client.notify("session/cancel", { sessionId })
      yield* fake.waitFor((c) => c.type === "abort_message")
      yield* fake.emit(Fake.turnFinished(conversation, "cancelled"))
      assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "cancelled" })
      const last = pipe(
        yield* client.updates,
        Arr.findLast((u) => u.toolCallId === "call-1"),
        Option.getOrUndefined
      )
      assert.strictEqual(last.status, "failed")
    }))

  it.live("asks for permission and forwards the decision to Letta", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("edit it") }).pipe(
        Effect.forkChild
      )
      yield* fake.waitFor(isInput)
      const conversation = yield* fake.conversation
      yield* fake.emit({
        type: "control_request",
        request_id: "perm-call-2",
        runtime: Fake.runtime(conversation),
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
          tool_call_id: "call-2",
          permission_suggestions: [{ id: "save-default", text: "Yes, and don't ask again for edits" }],
          blocked_path: null,
          diffs: [{
            mode: "advanced",
            fileName: "/work/src/a.ts",
            hunks: [{
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [{ type: "remove", content: "a" }, { type: "add", content: "b" }]
            }]
          }]
        }
      })
      const answer =
        (yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")) as any
      assert.deepStrictEqual(answer.payload, {
        kind: "approval_response",
        request_id: "perm-call-2",
        decision: { behavior: "allow" }
      })
      const [request] = yield* client.agentRequests
      assert.strictEqual(request?.method, "session/request_permission")
      assert.deepStrictEqual(request?.params.options.map((o: any) => [o.optionId, o.kind]), [
        ["allow", "allow_once"],
        ["always:save-default", "allow_always"],
        ["reject", "reject_once"]
      ])
      assert.strictEqual(request?.params.toolCall.title, "Edit src/a.ts")
      assert.deepStrictEqual(request?.params.toolCall.content, [{
        type: "diff",
        path: "/work/src/a.ts",
        oldText: "a",
        newText: "b"
      }])
      yield* fake.emit(Fake.turnFinished(conversation))
      yield* Fiber.join(prompt)
    }))

  it.live("switches mode and model through config options", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      // A prompt starts the conversation, so the changes reach Letta as they are made.
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(Effect.forkChild)
      yield* fake.waitFor(isInput)
      const mode = yield* client.request("session/set_mode", { sessionId, modeId: "acceptEdits" })
      assert.deepStrictEqual(mode.result, {})
      const change = (yield* fake.waitFor((c) => c.type === "change_device_state")) as any
      assert.deepStrictEqual(change.payload, { mode: "acceptEdits" })
      yield* client.update((u) => u.sessionUpdate === "current_mode_update" && u.currentModeId === "acceptEdits")

      const model = yield* client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        value: "openai/gpt-5"
      })
      assert.strictEqual(model.result.configOptions[0].currentValue, "openai/gpt-5")
      const update = (yield* fake.waitFor((c) => c.type === "update_model")) as any
      assert.deepStrictEqual(update.payload, { model_id: "openai/gpt-5", model_handle: "openai/gpt-5" })

      const bad = yield* client.request("session/set_config_option", { sessionId, configId: "mode", value: "yolo" })
      assert.strictEqual(bad.error?.code, -32602)
    }))

  it.live("runs Letta slash commands typed into the prompt", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      yield* client.update((u) => u.sessionUpdate === "available_commands_update")
      const reply = yield* client.request("session/prompt", { sessionId, prompt: text("/compact now") })
      assert.deepStrictEqual(reply.result, { stopReason: "end_turn" })
      const command = (yield* fake.waitFor((c) => c.type === "execute_command")) as any
      assert.strictEqual(command.command_id, "compact")
      assert.strictEqual(command.args, "now")
      const output = pipe(
        yield* client.updates,
        Arr.findFirst((u) => u.sessionUpdate === "agent_message_chunk"),
        Option.getOrUndefined
      )
      assert.strictEqual(output.content.text, "Compacted.")
      assert.isUndefined(pipe(yield* Ref.get(fake.commands), Arr.findFirst(isInput), Option.getOrUndefined))
    }))

  it.live("loads a session by replaying its history before responding", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => ({
        success: true,
        has_more: false,
        next_before: null,
        messages: [
          { id: "m3", message_type: "assistant_message", content: "Done!", date: "" },
          {
            id: "m2",
            message_type: "tool_call_message",
            tool_call: { tool_call_id: "h1", name: "Read", arguments: "{\"file_path\":\"/work/README.md\"}" },
            date: ""
          },
          {
            id: "m1",
            message_type: "user_message",
            content: "<system-reminder>ctx</system-reminder>Read the readme",
            date: ""
          }
        ]
      }))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      const loaded = yield* client.request("session/load", { sessionId: "conv-old", cwd: "/work", mcpServers: [] })
      assert.strictEqual(loaded.result.modes.currentModeId, "standard")
      const updates = yield* client.updates
      assert.deepStrictEqual(Arr.map(updates.slice(0, 3), (u) => u.sessionUpdate), [
        "user_message_chunk",
        "tool_call",
        "agent_message_chunk"
      ])
      assert.strictEqual(updates[0].content.text, "Read the readme")
      assert.strictEqual(updates[1].title, "Read README.md")

      const missing = yield* client.request("session/load", { sessionId: "missing", cwd: "/work", mcpServers: [] })
      assert.strictEqual(missing.error?.code, -32002)
    }))

  it.live("replays a history Letta returns in several pages, oldest first", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const message = (id: string) => ({ id, message_type: "assistant_message", content: `Message ${id}`, date: "" })
      yield* fake.on("conversation_messages_list", (command: any) =>
        command.query.before === undefined
          ? { success: true, has_more: true, next_before: "m3", messages: [message("m4"), message("m3")] }
          : { success: true, has_more: false, next_before: null, messages: [message("m2"), message("m1")] })
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      yield* client.request("session/load", { sessionId: "conv-old", cwd: "/work", mcpServers: [] })
      const replayed = Arr.filter(yield* client.updates, (u) => u.sessionUpdate === "agent_message_chunk")
      assert.deepStrictEqual(Arr.map(replayed, (u) => u.content.text), [
        "Message m1",
        "Message m2",
        "Message m3",
        "Message m4"
      ])
      const requests = Arr.filter(yield* Ref.get(fake.commands), (c) => c.type === "conversation_messages_list")
      assert.deepStrictEqual(Arr.map(requests, (c: any) => c.query.before), [undefined, "m3"])
    }))

  it.live("lists sessions for a project", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make, { agentId: Option.some(Fake.AGENT_ID) })
      yield* client.request("initialize", initializeV1)
      const scoped = yield* client.request("session/list", { cwd: "/work" })
      assert.deepStrictEqual(scoped.result.sessions, [{
        sessionId: "conv-a",
        cwd: "/work",
        title: "Fix the build",
        updatedAt: "2026-10-15T10:00:00Z"
      }])
      const all = yield* client.request("session/list", {})
      assert.deepStrictEqual(all.result.sessions.map((s: any) => s.sessionId), ["conv-a", "conv-b"])
    }))

  it.live("waits for a queued prompt to start before honouring turn_finished", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "queued" }))
      const { client, sessionId } = yield* setupV1(fake)
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("next") }).pipe(Effect.forkChild)
      const input = (yield* fake.waitFor(isInput)) as any
      const conversation = yield* fake.conversation
      const clientMessageId = input.payload.messages[0].client_message_id
      // The end of earlier background work must not end our queued turn.
      yield* fake.emit(Fake.turnFinished(conversation))
      yield* Effect.sleep("50 millis")
      assert.isUndefined(prompt.pollUnsafe())
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "user_message", id: "u", otid: clientMessageId, content: "next" })
      )
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a", otid: "o", content: "ok" })
      )
      yield* fake.emit(Fake.turnFinished(conversation))
      assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "end_turn" })
      assert.notInclude(Arr.map(yield* client.updates, (u) => u.sessionUpdate), "user_message_chunk")
    }))
})

describe("ACP v2 sessions", () => {
  it.live("returns availableCommands and v2 config options from session/new", () =>
    Effect.gen(function*() {
      const { client, created } = yield* setupV2(yield* Fake.make)
      assert.deepStrictEqual(created.result.configOptions.map((o: any) => o.configId), [
        "model",
        "reasoning_effort",
        "mode"
      ])
      assert.deepStrictEqual(created.result.availableCommands[1], {
        type: "command",
        name: "compact",
        description: "Summarize the conversation to free up context"
      })
      // A v2 client drops a command entry without its `type`, in the response and in the update alike.
      const update = yield* client.update((u: any) => u.sessionUpdate === "available_commands_update")
      assert.isAbove(update.availableCommands.length, 0)
      assert.isTrue(update.availableCommands.every((c: any) => c.type === "command"))
    }))

  it.live("answers session/prompt on insertion and ends the turn with state_update", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const reply = yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      assert.isString(reply.result.messageId)
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "running")
      const beforeReply = yield* client.updates
      const echoAt = Arr.findFirstIndex(beforeReply, (u) => u.sessionUpdate === "user_message")
      const runningAt = Arr.findFirstIndex(
        beforeReply,
        (u) => u.sessionUpdate === "state_update" && u.state === "running"
      )
      assert.ok(Option.isSome(echoAt))
      assert.ok(Option.isSome(runningAt))
      if (Option.isSome(echoAt) && Option.isSome(runningAt)) {
        assert.ok(echoAt.value < runningAt.value)
        const echo = beforeReply[echoAt.value]
        assert.strictEqual(echo.messageId, reply.result.messageId)
        assert.deepStrictEqual(echo.content, text("hello"))
      }
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a", otid: "o", content: "hi" })
      )
      yield* fake.emit(Fake.turnFinished(conversation))
      const idle = yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")
      assert.deepStrictEqual(idle, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" })
    }))

  for (const echoPrompts of [false, true]) {
    it.live(`T3 can finish consecutive turns before and after resume (echoPrompts=${echoPrompts})`, () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake, { echoPrompts })
        const turn = Effect.fnUntraced(function*(words: string) {
          const from = (yield* client.updates).length
          const prompt = text(words)
          const receipt = yield* client.request("session/prompt", { sessionId, prompt })
          const messageId = receipt.result.messageId
          assert.isString(messageId)
          const conversation = yield* fake.conversation
          yield* fake.emit(Fake.delta(conversation, { message_type: "assistant_message", id: words, content: "ok" }))
          yield* fake.emit(Fake.turnFinished(conversation))
          yield* client.update(idle, from)
          yield* client.dispatched
          // T3 ignores idle until a user message has marked the work accepted.
          const updates = pipe(
            yield* client.updates,
            Arr.drop(from),
            Arr.filter((u) => u.sessionUpdate === "user_message" || u.sessionUpdate === "state_update")
          )
          assert.deepStrictEqual(updates, [
            { sessionUpdate: "user_message", messageId, ...(echoPrompts ? { content: prompt } : {}) },
            { sessionUpdate: "state_update", state: "running" },
            { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
          ])
        })
        yield* turn("first")
        yield* turn("second")
        assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
        const resumed = yield* client.request("session/resume", {
          cwd: "/work",
          sessionId,
          replayFrom: { type: "start" }
        })
        assert.isDefined(resumed.result)
        yield* turn("third")
        yield* turn("fourth")
        assert.lengthOf(yield* sent(fake, "input"), 4)
      }))
  }

  // Same T3 lifecycle as the text turns above, with a shell tool and permission gate (#75).
  for (const echoPrompts of [false, true]) {
    it.live(`T3 can finish consecutive shell-tool turns (echoPrompts=${echoPrompts})`, () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake, { echoPrompts })
        const turn = Effect.fnUntraced(function*(words: string, toolCallId: string) {
          const from = (yield* client.updates).length
          const prompt = text(words)
          const receipt = yield* client.request("session/prompt", { sessionId, prompt })
          const messageId = receipt.result.messageId
          assert.isString(messageId)
          const conversation = yield* fake.conversation
          yield* fake.emit({
            type: "control_request",
            request_id: `perm-${toolCallId}`,
            runtime: Fake.runtime(conversation),
            request: {
              subtype: "can_use_tool",
              tool_name: "Bash",
              input: { command: "Write-Output hi", description: "PowerShell-shaped shell" },
              tool_call_id: toolCallId,
              permission_suggestions: [],
              blocked_path: null
            }
          })
          yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action", from)
          yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")
          yield* fake.emit(
            Fake.delta(conversation, { message_type: "client_tool_start", tool_call_id: toolCallId, tool_name: "Bash" })
          )
          yield* fake.emit(Fake.delta(conversation, {
            message_type: "tool_return_message",
            id: `tool-return-${toolCallId}`,
            tool_call_id: toolCallId,
            status: "success",
            tool_return: "hi\n"
          }))
          yield* fake.emit(
            Fake.delta(conversation, {
              message_type: "assistant_message",
              id: `a-${toolCallId}`,
              content: "done"
            })
          )
          yield* fake.emit(Fake.turnFinished(conversation))
          yield* client.update(idle, from)
          yield* client.dispatched
          const updates = pipe(
            yield* client.updates,
            Arr.drop(from),
            Arr.filter((u) => u.sessionUpdate === "user_message" || u.sessionUpdate === "state_update")
          )
          assert.deepStrictEqual(updates, [
            { sessionUpdate: "user_message", messageId, ...(echoPrompts ? { content: prompt } : {}) },
            { sessionUpdate: "state_update", state: "running" },
            { sessionUpdate: "state_update", state: "requires_action" },
            { sessionUpdate: "state_update", state: "running" },
            { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }
          ])
          const toolDone = pipe(
            yield* client.updates,
            Arr.drop(from),
            Arr.findLast((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === toolCallId),
            Option.getOrUndefined
          )
          assert.strictEqual(toolDone?.status, "completed")
        })
        yield* turn("run one", "sh-1")
        yield* turn("run two", "sh-2")
        assert.lengthOf(yield* sent(fake, "input"), 4)
      }))
  }

  it.live("omits the prompt echo for other clients when echoPrompts is false", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake, { echoPrompts: false })
      yield* client.request("initialize", { protocolVersion: 2, info: { name: "other", version: "1" } })
      const created = yield* client.request("session/new", { cwd: "/work" })
      yield* client.request("session/prompt", {
        sessionId: created.result.sessionId,
        prompt: text("hello")
      })
      const conversation = yield* fake.conversation
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a", otid: "o", content: "hi" })
      )
      yield* fake.emit(Fake.turnFinished(conversation))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")
      assert.notInclude(Arr.map(yield* client.updates, (u) => u.sessionUpdate), "user_message")
    }))

  it.live("reports errors after insertion as idle with stopReason error", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.turnFinished(conversation, "insufficient_credits", { error: "Out of credits" }))
      const idle = yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")
      assert.deepStrictEqual(idle, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: -32603, message: "Out of credits" }
      })
    }))

  it.live("shows shell tools as agent-owned terminals and blocks on approval", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("test it") })
      const conversation = yield* fake.conversation
      yield* fake.emit({
        type: "control_request",
        request_id: "perm-sh",
        runtime: Fake.runtime(conversation),
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "npm test", description: "Run tests" },
          tool_call_id: "sh",
          permission_suggestions: [],
          blocked_path: null
        }
      })
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action")
      yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")
      const [request] = yield* client.agentRequests
      assert.strictEqual(request?.params.title, "`npm test`")
      assert.strictEqual(request?.params.subject.type, "tool_call")
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "client_tool_start", tool_call_id: "sh", tool_name: "Bash" })
      )
      yield* fake.emit(Fake.delta(conversation, {
        message_type: "tool_return_message",
        id: "tool-return-sh",
        tool_call_id: "sh",
        status: "success",
        tool_return: "all tests passed\n"
      }))
      yield* fake.emit(Fake.turnFinished(conversation))
      yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "idle")
      const terminals = Arr.filter(yield* client.updates, (u) => u.sessionUpdate === "terminal_update")
      assert.strictEqual(terminals[0].command, "npm test")
      assert.strictEqual(Buffer.from(terminals[1].output.data, "base64").toString(), "all tests passed\n")
      assert.deepStrictEqual(terminals[1].exitStatus, { exitCode: 0 })
      const final = pipe(
        yield* client.updates,
        Arr.findLast((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "sh"),
        Option.getOrUndefined
      )
      assert.strictEqual(final.status, "completed")
      assert.deepStrictEqual(final.content, [{ type: "terminal", terminalId: "sh" }])
    }))

  it.live("emits plan_update from UpdatePlan", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("plan it") })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.delta(conversation, {
        message_type: "tool_call_message",
        id: "p",
        tool_call: {
          tool_call_id: "plan-1",
          name: "UpdatePlan",
          arguments:
            "{\"plan\":[{\"step\":\"Write tests\",\"status\":\"completed\"},{\"step\":\"Ship\",\"status\":\"in_progress\"}]}"
        }
      }))
      const plan = yield* client.update((u) => u.sessionUpdate === "plan_update")
      assert.deepStrictEqual(plan.plan.entries, [
        { content: "Write tests", status: "completed", priority: "medium" },
        { content: "Ship", status: "in_progress", priority: "medium" }
      ])
    }))

  it.live("resumes with replay and reports the foreground state first", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => ({
        success: true,
        has_more: false,
        next_before: null,
        messages: [{ id: "m1", message_type: "assistant_message", content: "Earlier answer", date: "" }]
      }))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const resumed = yield* client.request("session/resume", {
        sessionId: "conv-old",
        cwd: "/work",
        replayFrom: { type: "start" }
      })
      assert.deepStrictEqual(resumed.result.configOptions.map((o: any) => o.configId), [
        "model",
        "reasoning_effort",
        "mode"
      ])
      assert.isAbove(resumed.result.availableCommands.length, 0)
      assert.isTrue(resumed.result.availableCommands.every((c: any) => c.type === "command"))
      const updates = yield* client.updates
      // The message emptied, its chunk, the end of the replay, and only then what is not history.
      assert.deepStrictEqual(updates.slice(0, 4), [
        { sessionUpdate: "agent_message", messageId: "m1", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Earlier answer" } },
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "session_info_update", title: "Earlier work" }
      ])
      assert.isTrue(Arr.some(updates, (u) => u.sessionUpdate === "state_update" && u.state === "idle"))

      const bad = yield* client.request("session/resume", {
        sessionId: "conv-old",
        cwd: "/work",
        replayFrom: { type: "_later" }
      })
      assert.strictEqual(bad.error?.code, -32602)
    }))

  it.live("closes a session", () =>
    Effect.gen(function*() {
      const { client, sessionId } = yield* setupV2(yield* Fake.make)
      assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
      assert.strictEqual(
        (yield* client.request("session/prompt", { sessionId, prompt: text("x") })).error?.code,
        -32002
      )
    }))
})

// T3 Code offers its own MCP server over stdio as `t3-code` (fixtures/t3-mcp-negotiation.json). stdio servers
// start in the session's cwd, so it has to exist.
const t3Mcp = Effect.runSync(
  Effect.gen(function*() {
    const path = yield* Path.Path
    const server = yield* path.fromFileUrl(new URL("./fixtures/mcp-server.mjs", import.meta.url))
    return {
      cwd: path.dirname(server),
      server: { type: "stdio", name: "t3-code", command: process.execPath, args: [server], env: [] }
    }
  }).pipe(Effect.provide(NodePath.layer))
)

/** Letta Code 0.34.9x reports its queue with nothing in `removed`, so only the prompt's echo says it started. */
const queueFrame = (conversation: string, queue: ReadonlyArray<unknown>) => ({
  type: "update_queue",
  runtime: Fake.runtime(conversation),
  event_seq: 10,
  emitted_at: "2026-12-15T17:31:17.020Z",
  idempotency_key: "queue",
  queue,
  removed: []
})

const startQueued = (fake: Fake.FakeLetta, conversation: string, clientMessageId: string, run: string) =>
  Effect.gen(function*() {
    yield* fake.emit(queueFrame(conversation, [{ id: "q-1", client_message_id: clientMessageId, kind: "message" }]))
    yield* fake.emit(
      Fake.delta(conversation, { message_type: "user_message", id: `u-${run}`, otid: clientMessageId, content: "x" })
    )
    yield* fake.emit(queueFrame(conversation, []))
  })

const endRun = (fake: Fake.FakeLetta, conversation: string, run: string) =>
  Effect.gen(function*() {
    yield* fake.emit(
      Fake.delta(conversation, { message_type: "assistant_message", id: `a-${run}`, run_id: run, content: "Done." })
    )
    yield* fake.emit(Fake.delta(conversation, { message_type: "usage_statistics", context_tokens: 200, run_id: run }))
    yield* fake.emit(Fake.delta(conversation, { message_type: "stop_reason", stop_reason: "end_turn", run_id: run }))
    yield* fake.emit({ ...Fake.turnFinished(conversation, "end_turn", { run_id: run }), event_seq: 99 })
    yield* fake.emit(queueFrame(conversation, []))
  })

/** A tool call Letta asks approval for, approved through `can_use_tool`. */
const approvedTool = (
  fake: Fake.FakeLetta,
  conversation: string,
  run: string,
  tool: {
    readonly id: string
    readonly name: string
    readonly input: Record<string, unknown>
    readonly arguments: string
  }
) =>
  Effect.gen(function*() {
    yield* fake.emit(Fake.delta(conversation, {
      message_type: "approval_request_message",
      id: `ar-${tool.id}`,
      run_id: run,
      tool_call: { tool_call_id: tool.id, name: tool.name, arguments: tool.arguments }
    }))
    yield* fake.emit(Fake.delta(conversation, { message_type: "stop_reason", stop_reason: "requires_approval" }))
    yield* fake.emit({
      type: "control_request",
      request_id: `perm-${tool.id}`,
      runtime: Fake.runtime(conversation),
      request: {
        subtype: "can_use_tool",
        tool_name: tool.name,
        input: tool.input,
        tool_call_id: tool.id,
        permission_suggestions: [],
        blocked_path: null
      }
    })
    yield* fake.waitFor((c: any) =>
      c.type === "input" && c.payload.kind === "approval_response" && c.payload.request_id === `perm-${tool.id}`
    )
    yield* fake.emit(Fake.delta(conversation, { message_type: "approval_classification_end", run_id: run }))
  })

/** A PowerShell command and a `t3-code` MCP tool call in one queued run, each approved first, then its reply. */
const toolRun = (fake: Fake.FakeLetta, conversation: string, run: string) =>
  Effect.gen(function*() {
    const shell = `sh-${run}`
    yield* approvedTool(fake, conversation, run, {
      id: shell,
      name: "Bash",
      input: { command: "Get-Date" },
      arguments: "{\"command\":\"Get-Date\"}"
    })
    yield* fake.emit(Fake.delta(conversation, { message_type: "client_tool_start", tool_call_id: shell, run_id: run }))
    yield* fake.emit(Fake.delta(conversation, {
      message_type: "client_tool_end",
      tool_call_id: shell,
      status: "success",
      run_id: run
    }))
    yield* fake.emit(Fake.delta(conversation, {
      message_type: "tool_return_message",
      id: `tr-${shell}`,
      run_id: run,
      tool_call_id: shell,
      status: "success",
      tool_return: "Tuesday\n"
    }))
    const mcp = `mcp-${run}`
    yield* approvedTool(fake, conversation, run, {
      id: mcp,
      name: "mcp__t3-code__echo",
      input: { text: "hi" },
      arguments: "{\"text\":\"hi\"}"
    })
    yield* fake.emit({
      type: "external_tool_call_request",
      request_id: `ext-${run}`,
      runtime: Fake.runtime(conversation),
      tool_call_id: mcp,
      tool_name: "mcp__t3-code__echo",
      input: { text: "hi" }
    })
    yield* fake.waitFor((c: any) => c.type === "external_tool_call_response" && c.request_id === `ext-${run}`)
    yield* fake.emit(Fake.delta(conversation, {
      message_type: "tool_return_message",
      id: `tr-${mcp}`,
      run_id: run,
      tool_call_id: mcp,
      status: "success",
      tool_return: "hi"
    }))
    yield* endRun(fake, conversation, run)
  })

/** T3 Code's session: its initialize, its MCP server, and Letta queueing every prompt, as in #75's log. */
const setupT3 = (fake: Fake.FakeLetta) =>
  Effect.gen(function*() {
    yield* fake.on("input", (c: any) => ({
      success: true,
      accepted: true,
      disposition: c.payload.kind === "create_message" ? "queued" : "started"
    }))
    const client = yield* start(fake, { echoPrompts: false })
    yield* client.request("initialize", initializeHybrid)
    const created = yield* client.request("session/new", { cwd: t3Mcp.cwd, mcpServers: [t3Mcp.server] })
    return { client, sessionId: created.result.sessionId as string }
  })

/** Sends a prompt as T3 Code does, plays Letta's run for it, and returns once lacp reports idle. */
const t3Turn = (
  client: TestClient,
  fake: Fake.FakeLetta,
  sessionId: string,
  words: string,
  run: (conversation: string) => Effect.Effect<void>
) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    const prompt = yield* client.start("session/prompt", { sessionId, prompt: text(words) })
    const input = (yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === words)) as any
    yield* prompt.response
    const conversation = yield* fake.conversation
    yield* startQueued(fake, conversation, input.payload.messages[0].client_message_id, words)
    yield* run(conversation)
    yield* client.update(idle, from)
    yield* client.dispatched
    return prompt.id
  })

/** Waits until `check` holds. */
const until = (check: Effect.Effect<boolean>): Effect.Effect<void> =>
  Effect.flatMap(check, (ok) => ok ? Effect.void : Effect.sleep("5 millis").pipe(Effect.andThen(until(check))))

const isIdleOnWire = ({ from, message }: WireMessage) =>
  from === "agent" && message.method === "session/update" && idle(message.params.update)

const lastIdleAt = (wire: ReadonlyArray<WireMessage>) => Option.getOrThrow(Arr.findLastIndex(wire, isIdleOnWire))

describe("T3 Code settles each turn from lacp's ACP v2 wire (#75)", () => {
  it.live("queued text turns on a session with the t3-code MCP server, as in the Windows log", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupT3(fake)
      const settled: Array<T3.Settled> = []
      for (const words of ["first", "second"]) {
        const prompt = yield* t3Turn(client, fake, sessionId, words, (c) => endRun(fake, c, words))
        const wire = yield* client.wire
        settled.push({ prompt, status: "completed", at: lastIdleAt(wire) })
        assert.deepStrictEqual(T3.replay(wire), { settled, reopened: [] })
      }
    }))

  it.live("queued PowerShell and t3-code MCP tool turns, each approved", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupT3(fake)
      const settled: Array<T3.Settled> = []
      for (const words of ["run one", "run two"]) {
        const prompt = yield* t3Turn(client, fake, sessionId, words, (c) => toolRun(fake, c, words))
        const wire = yield* client.wire
        settled.push({ prompt, status: "completed", at: lastIdleAt(wire) })
        assert.deepStrictEqual(T3.replay(wire), { settled, reopened: [] })
      }
      assert.deepStrictEqual(
        Arr.map(yield* sent(fake, "external_tool_call_response"), (c) => c.result),
        [{ content: [{ type: "text", text: "hi" }] }, { content: [{ type: "text", text: "hi" }] }]
      )
    }))

  // What lacp up to 0.6.1 sent T3 with prompt echoes off (the default): everything but `user_message`.
  it.live("the same turn without its user_message never settles", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupT3(fake)
      const prompt = yield* t3Turn(client, fake, sessionId, "run", (c) => toolRun(fake, c, "run"))
      const withoutEcho = Arr.filter(
        yield* client.wire,
        ({ message }) => message.method !== "session/update" || message.params.update.sessionUpdate !== "user_message"
      )
      assert.deepStrictEqual(T3.replay(withoutEcho), {
        settled: [],
        reopened: [],
        open: { prompt, workAccepted: false, agentWork: "idle", openRequests: 0 }
      })
    }))

  it.live("a permission still open when Letta ends the turn holds it until T3 answers", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupT3(fake)
      yield* client.setPermissionPolicy(unanswered)
      const prompt = yield* t3Turn(client, fake, sessionId, "ask", (c) =>
        Effect.gen(function*() {
          yield* fake.emit({
            type: "control_request",
            request_id: "perm-open",
            runtime: Fake.runtime(c),
            request: {
              subtype: "can_use_tool",
              tool_name: "Bash",
              input: { command: "Get-Date" },
              tool_call_id: "open",
              permission_suggestions: [],
              blocked_path: null
            }
          })
          yield* client.update((u) => u.sessionUpdate === "state_update" && u.state === "requires_action")
          yield* endRun(fake, c, "ask")
        }))
      yield* until(Effect.map(client.agentNotifications, Arr.some((m) => m.method === "$/cancel_request")))
      const [asked] = yield* client.agentRequests
      assert.deepStrictEqual(T3.replay(yield* client.wire), {
        settled: [],
        reopened: [],
        open: { prompt, workAccepted: true, agentWork: "idle", openRequests: 1 }
      })
      // T3 Code ignores `$/cancel_request`: only the user's answer to the stale card closes it.
      yield* client.respond(asked?.id, { outcome: { outcome: "cancelled" } })
      const wire = yield* client.wire
      const answeredAt = Arr.findLastIndex(
        wire,
        ({ from, message }) => from === "client" && message.method === undefined && message.id === asked?.id
      )
      assert.deepStrictEqual(T3.replay(wire), {
        settled: [{ prompt, status: "completed", at: Option.getOrThrow(answeredAt) }],
        reopened: []
      })
    }))
})

describe("ACP permission decisions", () => {
  for (const [version, setup] of [["v1", setupV1], ["v2", setupV2]] as const) {
    it.live(`${version} accepts only permission choices offered on this request`, () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setup(fake)
        yield* client.request("session/prompt", { sessionId, prompt: text("test it") }).pipe(Effect.forkChild)
        yield* fake.waitFor(isInput)
        const conversation = yield* fake.conversation
        const permission = (id: string) => ({
          type: "control_request",
          request_id: `perm-${id}`,
          runtime: Fake.runtime(conversation),
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            input: { command: "npm test", description: "Run tests" },
            tool_call_id: id,
            permission_suggestions: [{ id: "s1", text: "Always allow npm test" }],
            blocked_path: null
          }
        })
        const decisions: Array<unknown> = []
        for (
          const [id, optionId] of [
            ["c-once", "allow"],
            ["c-always", "always:s1"],
            ["c-reject", "reject"],
            ["c-unknown", "other"],
            ["c-stale", "always:previous"],
            ["c-empty", ""]
          ] as const
        ) {
          yield* client.setPermissionPolicy(() => ({ outcome: { outcome: "selected", optionId } }))
          yield* fake.emit(permission(id))
          const answer =
            (yield* fake.waitFor((c: any) => c.type === "input" && c.payload.request_id === `perm-${id}`)) as any
          decisions.push(answer.payload.decision)
        }
        assert.deepStrictEqual(decisions, [
          { behavior: "allow" },
          { behavior: "allow", selected_permission_suggestion_ids: ["s1"] },
          { behavior: "deny", message: "The user rejected this tool call." },
          ...Arr.makeBy(3, () => ({ behavior: "deny", message: "The user cancelled the request." }))
        ])
      }))
  }
})
