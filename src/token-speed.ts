/**
 * Pure token-speed measurement and display formatting.
 *
 * The meter mirrors the decoding-speed definition of dsh-TUI's built-in TPS
 * readout: live estimates count token-bearing stream deltas from the first
 * token, settled steps use the provider's reported output usage when present,
 * and a turn accumulates the decode time and output tokens of its settled
 * steps (tool execution and request latency are excluded). No host types,
 * timers, or I/O live here, so the state machine is deterministic and directly
 * testable.
 * @module @dsh-tui-ecosystem/dsh-tui-token-speed/token-speed
 */

/** Below this decode span a speed sample is not meaningful and is not taken. */
export const MIN_SAMPLE_MS = 500

/** Displayed before any top-level turn has produced a measurable speed. */
export const EMPTY_SPEED_TEXT = '— tok/s'

export type SpeedPhase = 'empty' | 'idle' | 'live' | 'measured'

export type SpeedTone = 'dim' | 'accent' | 'success' | 'warning' | 'error'

/** One immutable reading of the displayed speed. */
export interface SpeedReading {
  readonly phase: SpeedPhase
  readonly speed?: number
  readonly outputTokens: number
  readonly decodeMs: number
  readonly estimated: boolean
  readonly turn?: number
  readonly step?: number
}

/** Result of consuming one meter event. */
export interface SpeedUpdate {
  readonly reading: SpeedReading
  readonly changed: boolean
  /** Whether the update must bypass the live-refresh throttle. */
  readonly force: boolean
}

export const EMPTY_READING: SpeedReading = Object.freeze({
  phase: 'empty',
  outputTokens: 0,
  decodeMs: 0,
  estimated: false,
})

interface StepState {
  readonly turn: number
  readonly step: number
  firstTokenAt?: number
  estimate: number
}

interface TurnState {
  readonly turn: number
  step?: StepState
  decodeMs: number
  decodeTokens: number
  sampled: boolean
  /** Some contributing step fell back to the local estimate. */
  hasEstimated: boolean
  speed?: number
  lastMeasured?: SpeedReading
}

function newTurn(turn: number): TurnState {
  return {
    turn,
    decodeMs: 0,
    decodeTokens: 0,
    sampled: false,
    hasEstimated: false,
  }
}

function sameReading(a: SpeedReading, b: SpeedReading): boolean {
  return a.phase === b.phase
    && a.speed === b.speed
    && a.outputTokens === b.outputTokens
    && a.decodeMs === b.decodeMs
    && a.estimated === b.estimated
    && a.turn === b.turn
    && a.step === b.step
}

/** Whether a value is a usable, non-negative reported output-token count. */
export function validOutputTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

/**
 * Per-session speed state machine.
 *
 * The owner feeds durable session events (`startTurn`, `startStep`, `endStep`,
 * `settleStep`, `failStep`, `endTurn`) and token-bearing live deltas (`chunk`).
 * Each method returns `undefined` when the event does not concern the state
 * currently being measured.
 */
export class SessionSpeedMeter {
  private turn?: TurnState
  private completed?: SpeedReading
  private activeReading?: SpeedReading

  /** The reading the footer should show right now. */
  get reading(): SpeedReading {
    return this.activeReading ?? this.completed ?? EMPTY_READING
  }

  /** The step currently open for live estimation, when there is one. */
  get openStep(): { readonly turn: number; readonly step: number } | undefined {
    const turn = this.turn
    const step = turn?.step
    return turn !== undefined && step !== undefined
      ? { turn: turn.turn, step: step.step }
      : undefined
  }

  private update(previous: SpeedReading): SpeedUpdate {
    const reading = this.reading
    return {
      reading,
      changed: !sameReading(previous, reading),
      force: reading.phase !== 'live' || previous.phase !== 'live',
    }
  }

  /** Freeze the open turn, if it produced a sample, into the idle reading. */
  private closeTurn(): void {
    const turn = this.turn
    this.turn = undefined
    this.activeReading = undefined
    if (turn === undefined) return
    if (!turn.sampled || turn.speed === undefined) return
    this.completed = {
      phase: 'idle',
      speed: turn.speed,
      outputTokens: turn.decodeTokens,
      decodeMs: turn.decodeMs,
      estimated: turn.hasEstimated,
      turn: turn.turn,
    }
  }

  private ensureTurn(turn: number): TurnState {
    if (this.turn?.turn === turn) return this.turn
    this.closeTurn()
    this.turn = newTurn(turn)
    return this.turn
  }

  /**
   * Open a new turn (`turn/start`). A previous open turn is closed first; its
   * completed speed stays visible until the new turn yields a real sample.
   */
  startTurn(turn: number): SpeedUpdate {
    const previous = this.reading
    this.closeTurn()
    this.turn = newTurn(turn)
    return this.update(previous)
  }

  /**
   * Open step `step` of `turn` (`step/start` or the first live frame of an
   * adopted attempt). Re-opening the step already open is a no-op, so a
   * retried or duplicated announcement never discards measured progress.
   */
  startStep(turn: number, step: number): SpeedUpdate | undefined {
    const previous = this.reading
    const current = this.ensureTurn(turn)
    if (current.step?.step === step) {
      return this.update(previous)
    }
    current.step = { turn, step, estimate: 0 }
    if (this.activeReading?.phase === 'live') {
      this.activeReading = current.lastMeasured
    }
    return this.update(previous)
  }

  /**
   * Feed one token-bearing delta. `tokens` is the fractional local estimate of
   * the fragment; non-positive fragments are ignored by the caller.
   */
  chunk(turn: number, step: number, at: number, tokens: number): SpeedUpdate | undefined {
    const previous = this.reading
    const current = this.turn
    const open = current?.step
    if (current === undefined || current.turn !== turn || open === undefined || open.step !== step) {
      return undefined
    }
    if (!Number.isFinite(at) || !Number.isFinite(tokens) || tokens <= 0) return undefined

    open.firstTokenAt ??= at
    open.estimate += tokens
    const elapsed = at - open.firstTokenAt
    if (elapsed <= MIN_SAMPLE_MS) return undefined

    const decodeMs = current.decodeMs + elapsed
    const outputTokens = current.decodeTokens + Math.ceil(open.estimate)
    const speed = outputTokens / (decodeMs / 1000)
    if (!Number.isFinite(speed)) return undefined

    this.activeReading = {
      phase: 'live',
      speed,
      outputTokens,
      decodeMs,
      estimated: true,
      turn,
      step,
    }
    return this.update(previous)
  }

  /**
   * Settle the open step from a durable `assistant/message` carrying its
   * reported output usage (when the adapter provided one). The step's live
   * estimate is replaced; the turn speed is the accumulated ratio of all of its
   * settled steps.
   */
  settleStep(turn: number, step: number, at: number, reportedOutputTokens?: number): SpeedUpdate | undefined {
    const previous = this.reading
    const current = this.turn
    const open = current?.step
    if (current === undefined || current.turn !== turn || open === undefined || open.step !== step) {
      return undefined
    }
    const firstTokenAt = open.firstTokenAt
    const estimate = Math.ceil(open.estimate)
    const real = validOutputTokens(reportedOutputTokens)
    current.step = undefined

    let sampled = false
    if (firstTokenAt !== undefined && Number.isFinite(at)) {
      const elapsed = at - firstTokenAt
      const outputTokens = real ?? estimate
      if (elapsed > MIN_SAMPLE_MS && outputTokens > 0) {
        current.decodeMs += elapsed
        current.decodeTokens += outputTokens
        current.sampled = true
        if (real === undefined) current.hasEstimated = true
        const speed = current.decodeTokens / (current.decodeMs / 1000)
        if (Number.isFinite(speed)) {
          current.speed = speed
          const reading: SpeedReading = {
            phase: 'measured',
            speed,
            outputTokens: current.decodeTokens,
            decodeMs: current.decodeMs,
            estimated: current.hasEstimated,
            turn: current.turn,
            step,
          }
          current.lastMeasured = reading
          this.activeReading = reading
          sampled = true
        }
      }
    }
    if (!sampled && this.activeReading?.phase === 'live') {
      this.activeReading = current.lastMeasured
    }
    return this.update(previous)
  }

  /** Drop the live estimate of a step that did not settle (`assistant/attempt`, abandoned attempt). */
  failStep(turn: number, step: number): SpeedUpdate | undefined {
    const previous = this.reading
    const current = this.turn
    if (current === undefined || current.turn !== turn) return undefined
    if (current.step?.step === step) current.step = undefined
    if (this.activeReading?.phase === 'live') {
      this.activeReading = current.lastMeasured
    }
    return this.update(previous)
  }

  /** Close a step without settling a message; its unsettled estimate is discarded. */
  endStep(turn: number, step: number): SpeedUpdate | undefined {
    return this.failStep(turn, step)
  }

  /** Close the turn (`turn/end`), freezing its sampled speed as the idle reading. */
  endTurn(turn: number): SpeedUpdate | undefined {
    const current = this.turn
    if (current === undefined || current.turn !== turn) return undefined
    const previous = this.reading
    this.closeTurn()
    return this.update(previous)
  }
}

/**
 * Local token estimate for a displayable stream fragment, weighted by script:
 * ASCII at ~4 characters/token, CJK and full-width forms at ~1.4, other scripts
 * at 2. This is only used until provider usage settles the step.
 */
export function estimateTokensFraction(text: string): number {
  if (text.length === 0) return 0
  if (!/[^\x00-\x7f]/.test(text)) return text.length / 4
  let ascii = 0
  let dense = 0
  let other = 0
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint < 0x80) ascii += 1
    else if (isDenseScript(codePoint)) dense += 1
    else other += 1
  }
  return ascii / 4 + dense / 1.4 + other / 2
}

function isDenseScript(codePoint: number): boolean {
  return (codePoint >= 0x1100 && codePoint <= 0x11ff)
    || (codePoint >= 0x2e80 && codePoint <= 0x33ff)
    || (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
    || (codePoint >= 0xa000 && codePoint <= 0xa4cf)
    || (codePoint >= 0xa960 && codePoint <= 0xa97f)
    || (codePoint >= 0xac00 && codePoint <= 0xd7af)
    || (codePoint >= 0xd7b0 && codePoint <= 0xd7ff)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xff61 && codePoint <= 0xffdc)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f200 && codePoint <= 0x1f2ff)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
}

function formatSpeedValue(speed: number): string {
  if (speed < 10) {
    const rounded = Math.round(speed * 10) / 10
    return rounded >= 10 ? '10' : rounded.toFixed(1)
  }
  return String(Math.round(speed))
}

/** Footer cell text: placeholder, live estimate (`~`), or settled/idle value. */
export function formatSpeedText(reading: SpeedReading): string {
  if (reading.speed === undefined) return EMPTY_SPEED_TEXT
  return `${reading.estimated ? '~' : ''}${formatSpeedValue(reading.speed)} tok/s`
}

/**
 * Semantic tone for the field. Idle/frozen values stay dim; colour by speed is
 * the same 50/20 threshold pair the built-in TPS readout uses.
 */
export function toneForReading(reading: SpeedReading, colorBySpeed: boolean): SpeedTone {
  if (!colorBySpeed || reading.speed === undefined || reading.phase === 'idle' || reading.phase === 'empty') {
    return 'dim'
  }
  if (reading.speed >= 50) return 'success'
  if (reading.speed >= 20) return 'accent'
  return 'warning'
}

function formatDecodeSeconds(decodeMs: number): string {
  const seconds = Math.max(0, decodeMs) / 1000
  return seconds >= 100 ? seconds.toFixed(0) : seconds.toFixed(1)
}

/** Hover detail (plain text, well under the host's 160-cell cap). */
export function formatSpeedDetail(reading: SpeedReading): string {
  if (reading.phase === 'empty' || reading.speed === undefined) return 'waiting for model output'
  const tokens = Math.max(0, Math.round(reading.outputTokens))
  const timing = `${tokens} output tokens / ${formatDecodeSeconds(reading.decodeMs)}s decode`
  switch (reading.phase) {
    case 'live':
      return `live estimate · ${timing} · tool time excluded`
    case 'measured':
      return `${reading.estimated ? 'estimated' : 'usage'} · turn ${reading.turn ?? '?'} · ${timing} · tool time excluded`
    case 'idle':
      return `last turn${reading.turn === undefined ? '' : ` ${reading.turn}`}${reading.estimated ? ' · estimated' : ''} · ${timing} · tool time excluded`
  }
}
