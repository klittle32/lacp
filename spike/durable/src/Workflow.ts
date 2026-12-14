/**
 * The Effect-native candidate: one prompt's turn as a durable workflow on the
 * real `ClusterWorkflowEngine` + `SingleRunner`, stored in a SQLite file.
 *
 * The workflow is deliberately the narrowest thing that exercises recovery:
 *
 * 1. the `submit` activity sends the prompt to the remote (its result is
 *    recorded, so a replay does not send it again);
 * 2. the workflow suspends on a `DurableDeferred` until the turn's end is
 *    known;
 * 3. the answer is the workflow's result.
 *
 * Nobody calls the process back when the remote ends a turn while the process
 * is down, so the deferred is completed by {@link bridge}, which asks the
 * remote. That is the reconciliation every design needs; the engine does not
 * supply it.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Config, Duration, Effect, FileSystem, Layer, Option, Path, Schedule, Schema } from "effect"
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster"
import * as Digest from "effect/crypto/Digest"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { Remote } from "./Remote.ts"

export const PromptTurn = Workflow.make("PromptTurn", {
  payload: { sessionId: Schema.String, messageId: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ messageId, sessionId }) => `${sessionId}/${messageId}`
})

/** The end of the turn, with its answer. */
export const Finished = DurableDeferred.make("finished", { success: Schema.String })

/**
 * Where a test asks the `submit` activity to stop after the remote took the
 * prompt and before the activity's result is recorded: the window a kill
 * cannot be kept out of.
 */
const hangAfterSubmit = Config.option(Config.String("SPIKE_HANG_AFTER_SUBMIT"))

/** The name a process gives itself, so a test can tell which process ran an activity. */
const processName = Config.String("SPIKE_NAME").pipe(Config.withDefault("unnamed"))

export const PromptTurnLive = PromptTurn.toLayer(
  Effect.fnUntraced(function*(payload) {
    const remote = yield* Remote
    const fs = yield* FileSystem.FileSystem
    yield* Activity.make({
      name: "submit",
      success: Schema.Boolean,
      execute: Effect.gen(function*() {
        const { duplicate } = yield* remote.submit(payload.messageId, yield* Effect.orDie(processName))
        const marker = yield* Effect.orDie(hangAfterSubmit)
        if (Option.isSome(marker)) {
          yield* Effect.orDie(fs.writeFileString(marker.value, "submitted"))
          return yield* Effect.never
        }
        return duplicate
      })
    })
    return yield* DurableDeferred.await(Finished)
  })
)

/**
 * Completes a turn's deferred once the remote reports its end. In lacp this
 * is two things: the live `turn_finished` frame, and a lookup after a restart.
 */
export const bridge = Effect.fnUntraced(function*(executionId: string, messageId: string) {
  const remote = yield* Remote
  const state = yield* remote.lookup(messageId).pipe(
    Effect.repeat({ until: (lookup) => lookup._tag === "Finished", schedule: Schedule.spaced("25 millis") })
  )
  if (state._tag !== "Finished") return
  yield* DurableDeferred.succeed(Finished, {
    token: DurableDeferred.tokenFromExecutionId(Finished, { workflow: PromptTurn, executionId }),
    value: state.answer
  })
})

/** How fast the single runner looks at its storage. The defaults suit a server (10 s message poll). */
export const FAST_POLLING = {
  entityMessagePollInterval: Duration.millis(50),
  entityReplyPollInterval: Duration.millis(25),
  refreshAssignmentsInterval: Duration.millis(200)
}

/**
 * The engine on a SQLite file in `directory`: SQL message storage and SQL
 * runner storage, as a real deployment of the candidate would use.
 */
export const engineLayer = (directory: string, options?: { readonly runnerStorage?: "sql" | "memory" }) =>
  Layer.unwrap(
    Effect.gen(function*() {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      yield* Effect.orDie(fs.makeDirectory(directory, { recursive: true }))
      return ClusterWorkflowEngine.layer.pipe(
        Layer.provideMerge(
          SingleRunner.layer({ runnerStorage: options?.runnerStorage ?? "sql", shardingConfig: FAST_POLLING })
        ),
        Layer.provideMerge(SqliteClient.layer({ filename: path.join(directory, "durable.sqlite") })),
        Layer.provide(Digest.layerWebCrypto)
      )
    })
  )

/** Everything a turn needs: the engine, the workflow's registration, and the remote. */
export const layer = (directory: string, options?: { readonly runnerStorage?: "sql" | "memory" }) =>
  PromptTurnLive.pipe(
    Layer.provideMerge(engineLayer(directory, options)),
    Layer.provideMerge(Remote.layer(directory))
  )
