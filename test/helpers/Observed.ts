/**
 * Observes what a test's server writes about itself: its log lines and its
 * tracing spans, as structured data.
 */
import { Array as Arr, Effect, Logger, pipe, References, Tracer } from "effect"

export interface Line {
  readonly level: string
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
}

export interface Observed {
  readonly lines: ReadonlyArray<Line>
  readonly spans: ReadonlyArray<Tracer.NativeSpan>
}

/** Runs `body` with its log lines (debug and above) and its spans collected. */
export const observed = <A, E, R>(body: (seen: Observed) => Effect.Effect<A, E, R>) => {
  const lines: Array<Line> = []
  const spans: Array<Tracer.NativeSpan> = []
  const collect = Logger.make<unknown, void>(({ fiber, logLevel, message }) => {
    lines.push({
      level: logLevel,
      message: pipe(Arr.isArray(message) ? message : [message], Arr.map((part) => String(part)), Arr.join(" ")),
      annotations: fiber.getRef(References.CurrentLogAnnotations)
    })
  })
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return body({ lines, spans }).pipe(
    Effect.provide(Logger.layer([collect])),
    Effect.provideService(References.MinimumLogLevel, "Debug"),
    Effect.provideService(Tracer.Tracer, tracer)
  )
}
