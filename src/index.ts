/**
 * dsh-TUI token-speed plugin: a persistent decoding-speed field in the prompt
 * footer.
 *
 * - Optional TUI seam: `ctx.tuiStatus.setField()` (dsh-TUI 0.20.x). Without a
 *   host providing it, the plugin is inert.
 * - Live estimate from `agent/assistant-stream` frames; settled steps use the
 *   durable `assistant/message` usage. Footer values stay visible while idle,
 *   showing the last completed turn's speed.
 * - Only top-level sessions drive the field: subagent sessions are ignored so
 *   their streams cannot overwrite the main speed readout.
 * - No timers, no session events appended, no runtime dependency on dsh-tui.
 * @module @dsh-tui-ecosystem/dsh-tui-token-speed
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
// Type-only: resolves the `agent/assistant-stream` event declaration.
import type {} from '@deepseek-ai/dsh-agent'
import {
  EMPTY_READING,
  SessionSpeedMeter,
  estimateTokensFraction,
  formatSpeedDetail,
  formatSpeedText,
  toneForReading,
  validOutputTokens,
  type SpeedPhase,
  type SpeedReading,
  type SpeedTone,
  type SpeedUpdate,
} from './token-speed.js'

export const name = 'token-speed'

/**
 * Wait for the TUI footer seam instead of probing it once in `apply`: on a
 * cold boot the plugin row can activate before dsh-tui-extensions has mounted
 * `tuiStatus`. Cordis keeps the fiber pending until that service appears and
 * re-applies it if the service is re-provided. A host without the seam leaves
 * this plugin pending and inert.
 */
export const inject = ['tuiStatus'] as const

/** Footer slot names accepted by `tuiStatus.setField`. */
export type StatusSlot = 'left-tail' | 'right-head' | 'right-tail'

/** Configurable knobs; every key has a sane default. */
export type Config = {
  /** Footer group position. Default `'right-head'`. */
  slot?: StatusSlot
  /** Hard text cap in terminal cells, clamped by the host to 1..32. Default 16. */
  maxCells?: number
  /** Hide the field below this terminal width, clamped to 0..400. Default 0. */
  minColumns?: number
  /** Show the hover detail line. Default true. */
  showDetail?: boolean
  /** Colour the live value by speed (>=50 success, >=20 accent, else warning). Default true. */
  colorBySpeed?: boolean
}

// Explicit annotation keeps the emitted declaration stable across cosmokit
// versions; the assertion absorbs Schemastery's union-default inference noise
// (`Volatile<...>`) while leaving the runtime schema and Config type unchanged.
export const Config: Schemastery<Config> = z.object({
  slot: z.union([z.const('left-tail'), z.const('right-head'), z.const('right-tail')]).default('right-head'),
  maxCells: z.number().step(1).min(1).max(32).default(16),
  minColumns: z.number().step(1).min(0).max(400).default(0),
  showDetail: z.boolean().default(true),
  colorBySpeed: z.boolean().default(true),
}) as unknown as Schemastery<Config>

interface ResolvedConfig {
  readonly slot: StatusSlot
  readonly maxCells: number
  readonly minColumns: number
  readonly showDetail: boolean
  readonly colorBySpeed: boolean
}

/** Structural view of the TUI footer-field seam; the real type lives in dsh-tui. */
interface TuiStatusFieldOptions {
  readonly slot: StatusSlot
  readonly tone: SpeedTone
  readonly maxCells: number
  readonly minColumns: number
  readonly detail?: string
}

interface TuiStatusLike {
  setField?(
    key: string,
    text: string | number | boolean | undefined,
    options?: TuiStatusFieldOptions,
    identity?: Context,
  ): (() => void) | undefined
}

interface SessionRuntime {
  readonly meter: SessionSpeedMeter
  lastPublishedAt: number
  lastPublishedPhase?: SpeedPhase
}

interface StreamCursor {
  revision?: number
  attemptId?: string
  turn?: number
  step?: number
}

interface SessionHeaderLike {
  readonly origin?: unknown
  readonly delegationDepth?: unknown
}

interface SessionLike {
  readonly header?: SessionHeaderLike
}

const FIELD_KEY = 'token-speed:rate'
const LIVE_PUBLISH_INTERVAL_MS = 500

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function resolveConfig(config: Config): ResolvedConfig {
  const slot: StatusSlot = config.slot === 'left-tail' || config.slot === 'right-head' || config.slot === 'right-tail'
    ? config.slot
    : 'right-head'
  return {
    slot,
    maxCells: clampInteger(config.maxCells, 16, 1, 32),
    minColumns: clampInteger(config.minColumns, 0, 0, 400),
    showDetail: config.showDetail ?? true,
    colorBySpeed: config.colorBySpeed ?? true,
  }
}

function isSubagentSession(session: Session): boolean {
  const header = (session as SessionLike).header
  if (header === undefined) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asStepNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Token estimate carried by one live stream chunk; non-token chunks yield 0. */
function streamDeltaTokens(rawChunk: unknown): number {
  const chunk = asRecord(rawChunk)
  if (chunk === undefined) return 0
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    return typeof chunk.text === 'string' ? estimateTokensFraction(chunk.text) : 0
  }
  if (chunk.type === 'tool-call-delta') {
    const nameTokens = typeof chunk.name === 'string' ? estimateTokensFraction(chunk.name) : 0
    const argumentTokens = typeof chunk.argumentsDelta === 'string'
      ? estimateTokensFraction(chunk.argumentsDelta)
      : 0
    return nameTokens + argumentTokens
  }
  return 0
}

function acceptRevision(cursor: StreamCursor, revision: unknown): boolean {
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return true
  if (cursor.revision !== undefined && revision <= cursor.revision) return false
  cursor.revision = revision
  return true
}

/**
 * Wire the token-speed plugin.
 * @param ctx - Cordis context (session services and optional TUI seams).
 * @param config - Validated plugin config (schema defaults applied).
 */
export function apply(ctx: Context, config: Config = {}): void {
  const status = ctx.get('tuiStatus', false) as TuiStatusLike | undefined
  // Optional seam: no TUI footer service (or an older host without setField)
  // means there is nothing to show; stay inert and subscribe to nothing.
  if (status === undefined || typeof status.setField !== 'function') return

  const resolved = resolveConfig(config)
  const runtimes = new Map<Session, SessionRuntime>()
  const cursors = new WeakMap<object, StreamCursor>()
  let active = true
  let currentDispose: (() => void) | undefined
  let lastSignature: string | undefined
  let displaySession: Session | undefined

  const runtimeFor = (session: Session): SessionRuntime => {
    let runtime = runtimes.get(session)
    if (runtime === undefined) {
      runtime = { meter: new SessionSpeedMeter(), lastPublishedAt: Number.NEGATIVE_INFINITY }
      runtimes.set(session, runtime)
    }
    return runtime
  }

  const cursorFor = (agent: object): StreamCursor => {
    let cursor = cursors.get(agent)
    if (cursor === undefined) {
      cursor = {}
      cursors.set(agent, cursor)
    }
    return cursor
  }

  /**
   * Write the footer field when its payload changed. A live refresh is
   * throttled by the caller; updating swaps registration (set the new value,
   * then dispose the previous handle), so stale disposers never clear the new
   * value and the plugin fiber never accumulates per-refresh effects.
   */
  const publishReading = (
    reading: SpeedReading,
    now: number,
    runtime?: SessionRuntime,
  ): void => {
    if (!active) return
    const text = formatSpeedText(reading)
    const tone: SpeedTone = toneForReading(reading, resolved.colorBySpeed)
    const detail = resolved.showDetail ? formatSpeedDetail(reading) : undefined
    const options: TuiStatusFieldOptions = {
      slot: resolved.slot,
      tone,
      maxCells: resolved.maxCells,
      minColumns: resolved.minColumns,
      ...(detail === undefined ? {} : { detail }),
    }
    if (runtime !== undefined) {
      runtime.lastPublishedAt = now
      runtime.lastPublishedPhase = reading.phase
    }
    const signature = JSON.stringify([text, tone, detail, resolved.slot, resolved.maxCells, resolved.minColumns])
    if (signature === lastSignature) return

    let nextHandle: (() => void) | undefined
    try {
      nextHandle = status.setField?.(FIELD_KEY, text, options, ctx)
    } catch {
      return
    }
    const previousHandle = currentDispose
    currentDispose = typeof nextHandle === 'function' ? nextHandle : undefined
    lastSignature = signature
    // Dispose AFTER registering the replacement: the old token is stale, so
    // this only releases the old fiber effect and cannot clear the new value.
    previousHandle?.()
  }

  const showUpdate = (
    session: Session,
    runtime: SessionRuntime,
    update: SpeedUpdate | undefined,
    now: number,
  ): void => {
    if (!active) return
    if (session !== displaySession) {
      displaySession = session
      publishReading(runtime.meter.reading, now, runtime)
      return
    }
    if (update === undefined || !update.changed) return
    // Live estimates refresh at most twice per second; settled and final
    // readings always go through.
    if (!update.force && now - runtime.lastPublishedAt < LIVE_PUBLISH_INTERVAL_MS) return
    publishReading(update.reading, now, runtime)
  }

  // The field is resident from activation: before the first measured turn it
  // shows the placeholder instead of appearing out of nowhere later.
  publishReading(EMPTY_READING, 0)

  ctx.on('session/event', (session, event) => {
    if (isSubagentSession(session)) return

    switch (event.type) {
      case 'turn/start': {
        const runtime = runtimeFor(session)
        showUpdate(session, runtime, runtime.meter.startTurn(event.data.turn), event.time)
        break
      }
      case 'step/start': {
        const runtime = runtimeFor(session)
        showUpdate(session, runtime, runtime.meter.startStep(event.data.turn, event.data.step), event.time)
        break
      }
      case 'step/end': {
        const runtime = runtimeFor(session)
        showUpdate(session, runtime, runtime.meter.endStep(event.data.turn, event.data.step), event.time)
        break
      }
      case 'assistant/message': {
        const runtime = runtimeFor(session)
        const reported = validOutputTokens(event.data.usage?.outputTokens)
        showUpdate(
          session,
          runtime,
          runtime.meter.settleStep(event.data.turn, event.data.step, event.time, reported),
          event.time,
        )
        break
      }
      case 'assistant/attempt': {
        const runtime = runtimeFor(session)
        showUpdate(session, runtime, runtime.meter.failStep(event.data.turn, event.data.step), event.time)
        break
      }
      case 'turn/end': {
        const runtime = runtimeFor(session)
        showUpdate(session, runtime, runtime.meter.endTurn(event.data.turn), event.time)
        break
      }
      default:
        break
    }
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (isSubagentSession(agent.session)) return

    const record = asRecord(frame)
    if (record === undefined) return
    const type = record.type
    if (type !== 'start' && type !== 'chunk' && type !== 'end') return

    const cursor = cursorFor(agent)
    if (!acceptRevision(cursor, record.revision)) return
    const at = asFiniteNumber(record.time) ?? Date.now()
    const session = agent.session
    const runtime = runtimeFor(session)

    if (type === 'start') {
      const turn = asStepNumber(record.turn)
      const step = asStepNumber(record.step)
      if (turn === undefined || step === undefined) return
      cursor.attemptId = asNonEmptyString(record.attemptId)
      cursor.turn = turn
      cursor.step = step
      const update = runtime.meter.startStep(turn, step)
      if (update !== undefined) showUpdate(session, runtime, update, at)
      return
    }

    if (type === 'chunk') {
      const attemptId = asNonEmptyString(record.attemptId)
      if (attemptId !== undefined && attemptId !== cursor.attemptId) {
        // A reattach/resume can join an attempt mid-stream without its start
        // frame; adopt the step the durable stream left open.
        cursor.attemptId = attemptId
        const open = runtime.meter.openStep
        if (open !== undefined) {
          cursor.turn = open.turn
          cursor.step = open.step
        }
      }
      const turn = cursor.turn ?? runtime.meter.openStep?.turn
      const step = cursor.step ?? runtime.meter.openStep?.step
      if (turn === undefined || step === undefined) return

      const tokens = streamDeltaTokens(record.chunk)
      if (tokens <= 0) return
      const open = runtime.meter.openStep
      if (open === undefined || open.turn !== turn || open.step !== step) {
        runtime.meter.startStep(turn, step)
      }
      const update = runtime.meter.chunk(turn, step, at, tokens)
      if (update !== undefined) showUpdate(session, runtime, update, at)
      return
    }

    // type === 'end'
    const attemptId = asNonEmptyString(record.attemptId)
    if (cursor.attemptId !== undefined && attemptId !== undefined && attemptId !== cursor.attemptId) return
    const endedTurn = cursor.turn
    const endedStep = cursor.step
    cursor.attemptId = undefined
    cursor.turn = undefined
    cursor.step = undefined

    const outcome = asRecord(record.outcome)
    const kind = outcome?.kind
    const eventType = outcome?.eventType
    const discard = kind === 'abandoned'
      || (kind === 'committed' && eventType === 'assistant/attempt')
    if (!discard || endedTurn === undefined || endedStep === undefined) return
    const update = runtime.meter.failStep(endedTurn, endedStep)
    if (update !== undefined) showUpdate(session, runtime, update, at)
  })

  ctx.on('session/disposed', (session) => {
    runtimes.delete(session)
    if (displaySession !== session) return
    displaySession = undefined
    publishReading(EMPTY_READING, Date.now())
  })

  ctx.effect(() => () => {
    active = false
    const handle = currentDispose
    currentDispose = undefined
    lastSignature = undefined
    displaySession = undefined
    runtimes.clear()
    handle?.()
  }, 'token-speed footer field')
}
