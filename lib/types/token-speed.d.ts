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
export declare const MIN_SAMPLE_MS = 500;
/** Displayed before any top-level turn has produced a measurable speed. */
export declare const EMPTY_SPEED_TEXT = "\u2014 tok/s";
export type SpeedPhase = 'empty' | 'idle' | 'live' | 'measured';
export type SpeedTone = 'dim' | 'accent' | 'success' | 'warning' | 'error';
/** One immutable reading of the displayed speed. */
export interface SpeedReading {
    readonly phase: SpeedPhase;
    readonly speed?: number;
    readonly outputTokens: number;
    readonly decodeMs: number;
    readonly estimated: boolean;
    readonly turn?: number;
    readonly step?: number;
}
/** Result of consuming one meter event. */
export interface SpeedUpdate {
    readonly reading: SpeedReading;
    readonly changed: boolean;
    /** Whether the update must bypass the live-refresh throttle. */
    readonly force: boolean;
}
export declare const EMPTY_READING: SpeedReading;
/** Whether a value is a usable, non-negative reported output-token count. */
export declare function validOutputTokens(value: unknown): number | undefined;
/**
 * Per-session speed state machine.
 *
 * The owner feeds durable session events (`startTurn`, `startStep`, `endStep`,
 * `settleStep`, `failStep`, `endTurn`) and token-bearing live deltas (`chunk`).
 * Each method returns `undefined` when the event does not concern the state
 * currently being measured.
 */
export declare class SessionSpeedMeter {
    private turn?;
    private completed?;
    private activeReading?;
    /** The reading the footer should show right now. */
    get reading(): SpeedReading;
    /** The step currently open for live estimation, when there is one. */
    get openStep(): {
        readonly turn: number;
        readonly step: number;
    } | undefined;
    private update;
    /** Freeze the open turn, if it produced a sample, into the idle reading. */
    private closeTurn;
    private ensureTurn;
    /**
     * Open a new turn (`turn/start`). A previous open turn is closed first; its
     * completed speed stays visible until the new turn yields a real sample.
     */
    startTurn(turn: number): SpeedUpdate;
    /**
     * Open step `step` of `turn` (`step/start` or the first live frame of an
     * adopted attempt). Re-opening the step already open is a no-op, so a
     * retried or duplicated announcement never discards measured progress.
     */
    startStep(turn: number, step: number): SpeedUpdate | undefined;
    /**
     * Feed one token-bearing delta. `tokens` is the fractional local estimate of
     * the fragment; non-positive fragments are ignored by the caller.
     */
    chunk(turn: number, step: number, at: number, tokens: number): SpeedUpdate | undefined;
    /**
     * Settle the open step from a durable `assistant/message` carrying its
     * reported output usage (when the adapter provided one). The step's live
     * estimate is replaced; the turn speed is the accumulated ratio of all of its
     * settled steps.
     */
    settleStep(turn: number, step: number, at: number, reportedOutputTokens?: number): SpeedUpdate | undefined;
    /** Drop the live estimate of a step that did not settle (`assistant/attempt`, abandoned attempt). */
    failStep(turn: number, step: number): SpeedUpdate | undefined;
    /** Close a step without settling a message; its unsettled estimate is discarded. */
    endStep(turn: number, step: number): SpeedUpdate | undefined;
    /** Close the turn (`turn/end`), freezing its sampled speed as the idle reading. */
    endTurn(turn: number): SpeedUpdate | undefined;
}
/**
 * Local token estimate for a displayable stream fragment, weighted by script:
 * ASCII at ~4 characters/token, CJK and full-width forms at ~1.4, other scripts
 * at 2. This is only used until provider usage settles the step.
 */
export declare function estimateTokensFraction(text: string): number;
/** Footer cell text: placeholder, live estimate (`~`), or settled/idle value. */
export declare function formatSpeedText(reading: SpeedReading): string;
/**
 * Semantic tone for the field. Idle/frozen values stay dim; colour by speed is
 * the same 50/20 threshold pair the built-in TPS readout uses.
 */
export declare function toneForReading(reading: SpeedReading, colorBySpeed: boolean): SpeedTone;
/** Hover detail (plain text, well under the host's 160-cell cap). */
export declare function formatSpeedDetail(reading: SpeedReading): string;
//# sourceMappingURL=token-speed.d.ts.map