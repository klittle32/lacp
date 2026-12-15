import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Record as Rec, Schema } from "effect"
import * as ProjectV1 from "../src/acp/ProjectV1.ts"
import * as ProjectV2 from "../src/acp/ProjectV2.ts"
import * as V1 from "../src/acp/V1.ts"
import * as V2 from "../src/acp/V2.ts"
import * as Features from "../src/agent/Features.ts"
import * as ClientProfile from "../src/domain/ClientProfile.ts"
import * as Method from "../src/jsonrpc/Method.ts"
import { initializeHybrid, initializeV1, start } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const noQuirks = { noticesAsToolCalls: false, requiresPromptUpdate: false, everyModelOptions: false }

const v2Profile = (request: unknown) =>
  Effect.map(Schema.decodeUnknownEffect(V2.InitializeRequest)(request), V2.clientProfile)
const v1Profile = (request: unknown) =>
  Effect.map(Schema.decodeUnknownEffect(V1.InitializeRequest)(request), V1.clientProfile)

describe("client profile", () => {
  it.live("is not resolved before initialize", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      yield* client.dispatched
      assert.deepStrictEqual(yield* client.profile, Option.none())
    }))

  it.live("resolves T3 Code at initialize, with its quirks", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      yield* client.request("initialize", initializeHybrid)
      assert.deepStrictEqual(
        yield* client.profile,
        Option.some<ClientProfile.ClientProfile>({
          protocolVersion: 2,
          client: Option.some({ name: "t3-code", version: "0.0.0" }),
          capabilities: { terminalAuth: false, notices: true, elicitation: { form: true, url: true } },
          quirks: { noticesAsToolCalls: true, requiresPromptUpdate: true, everyModelOptions: true }
        })
      )
    }))

  it.live("resolves an unknown v2 client from its capabilities alone", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      yield* client.request("initialize", {
        protocolVersion: 2,
        info: { name: "some-editor", version: "3.1.0" },
        capabilities: { auth: { terminal: {} }, elicitation: { form: {} } }
      })
      assert.deepStrictEqual(
        yield* client.profile,
        Option.some<ClientProfile.ClientProfile>({
          protocolVersion: 2,
          client: Option.some({ name: "some-editor", version: "3.1.0" }),
          capabilities: { terminalAuth: true, notices: true, elicitation: { form: true, url: false } },
          quirks: noQuirks
        })
      )
    }))

  it.live("resolves a v1 client", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      yield* client.request("initialize", initializeV1)
      assert.deepStrictEqual(
        yield* client.profile,
        Option.some<ClientProfile.ClientProfile>({
          protocolVersion: 1,
          client: Option.some({ name: "test-client", version: "1.0.0" }),
          capabilities: { terminalAuth: false, notices: false, elicitation: { form: false, url: false } },
          quirks: noQuirks
        })
      )
    }))

  it.effect("reads v1 capabilities, including the legacy terminal-auth extension", () =>
    Effect.gen(function*() {
      const profile = yield* v1Profile({
        protocolVersion: 1,
        clientCapabilities: {
          session: { notices: {} },
          elicitation: { url: {} },
          _meta: { "terminal-auth": true }
        }
      })
      assert.deepStrictEqual(profile.client, Option.none())
      assert.deepStrictEqual(profile.capabilities, {
        terminalAuth: true,
        notices: true,
        elicitation: { form: false, url: true }
      })
      assert.deepStrictEqual(profile.quirks, noQuirks)
      const standard = yield* v1Profile({ protocolVersion: 1, clientCapabilities: { auth: { terminal: true } } })
      assert.isTrue(standard.capabilities.terminalAuth)
    }))

  it.effect("scopes each quirk to the client names and the protocol version it was seen on", () =>
    Effect.gen(function*() {
      const provider = yield* v2Profile({ protocolVersion: 2, info: { name: "t3-code-provider-letta", version: "1" } })
      assert.deepStrictEqual(provider.quirks, {
        noticesAsToolCalls: false,
        requiresPromptUpdate: false,
        everyModelOptions: true
      })
      const v1T3 = yield* v1Profile({
        protocolVersion: 1,
        clientInfo: { name: "t3-code", version: "1" },
        clientCapabilities: { session: { notices: {} } }
      })
      assert.deepStrictEqual(v1T3.quirks, noQuirks)
      assert.isTrue(ClientProfile.presentsNotices(v1T3))
    }))

  it.effect("gives the projectors their settings", () =>
    Effect.gen(function*() {
      const connection = { echoPrompts: true, noticeIdPrefix: "notice-abc" }
      const t3 = yield* v2Profile(initializeHybrid)
      assert.deepStrictEqual(ProjectV2.features(t3, connection), {
        promptEcho: "full",
        notices: false,
        noticeIdPrefix: "notice-abc",
        everyModelOptions: true
      })
      // T3 still gets an id-only user_message when echoes are off (#41 / #75 settle gate).
      assert.deepStrictEqual(ProjectV2.features(t3, { echoPrompts: false, noticeIdPrefix: "notice-abc" }), {
        promptEcho: "id",
        notices: false,
        noticeIdPrefix: "notice-abc",
        everyModelOptions: true
      })
      const other = yield* v2Profile({ protocolVersion: 2, info: { name: "some-editor", version: "1" } })
      assert.deepStrictEqual(ProjectV2.features(other, connection), {
        promptEcho: "full",
        notices: true,
        noticeIdPrefix: "notice-abc",
        everyModelOptions: false
      })
      assert.deepStrictEqual(ProjectV2.features(other, { echoPrompts: false, noticeIdPrefix: "notice-abc" }), {
        promptEcho: "none",
        notices: true,
        noticeIdPrefix: "notice-abc",
        everyModelOptions: false
      })
      assert.deepStrictEqual(ProjectV1.features(yield* v1Profile(initializeV1)), { notices: false })
      assert.deepStrictEqual(
        ProjectV1.features(yield* v1Profile({ protocolVersion: 1, clientCapabilities: { session: { notices: {} } } })),
        { notices: true }
      )
    }))

  it("records a reason for every quirk", () => {
    for (const rule of Rec.values(ClientProfile.QUIRKS)) assert.isAbove(rule.reason.length, 0)
  })
})

describe("agent features", () => {
  const Ping = Method.request("ping", Schema.Struct({}), Schema.Struct({}))
  const List = Method.request("list", Schema.Struct({}), Schema.Struct({}))
  const ping = Features.baseline<{ readonly list?: boolean }>([Method.handle(Ping, () => Effect.succeed({}))])
  const list = Features.advertised<{ readonly list?: boolean }>(
    (c) => ({ ...c, list: true }),
    [Method.handle(List, () => Effect.succeed({}))]
  )

  it("advertises a capability exactly when its handlers are registered", () => {
    const withList = Features.surface({}, [ping, list])
    assert.deepStrictEqual(withList.capabilities, { list: true })
    assert.isTrue(Option.isSome(withList.dispatcher.request("list")))
    assert.isTrue(Option.isSome(withList.dispatcher.request("ping")))

    const without = Features.surface({}, [ping])
    assert.deepStrictEqual(without.capabilities, {})
    assert.isTrue(Option.isNone(without.dispatcher.request("list")))
    assert.isTrue(Option.isSome(without.dispatcher.request("ping")))
  })

  it.live("serves every v1 session capability it advertises", () =>
    Effect.gen(function*() {
      const client = yield* start(yield* Fake.make)
      const reply = yield* client.request("initialize", initializeV1)
      assert.deepStrictEqual(reply.result.agentCapabilities, {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} }
      })
      for (const method of ["session/load", "session/list", "session/resume", "session/close"]) {
        const answer = yield* client.request(method, {})
        assert.notStrictEqual(answer.error?.code, -32601, method)
      }
    }))
})
