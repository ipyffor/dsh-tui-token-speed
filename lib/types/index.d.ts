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
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "token-speed";
/**
 * Wait for the TUI footer seam instead of probing it once in `apply`: on a
 * cold boot the plugin row can activate before dsh-tui-extensions has mounted
 * `tuiStatus`. Cordis keeps the fiber pending until that service appears and
 * re-applies it if the service is re-provided. A host without the seam leaves
 * this plugin pending and inert.
 */
export declare const inject: readonly ["tuiStatus"];
/** Footer slot names accepted by `tuiStatus.setField`. */
export type StatusSlot = 'left-tail' | 'right-head' | 'right-tail';
/** Configurable knobs; every key has a sane default. */
export type Config = {
    /** Footer group position. Default `'right-head'`. */
    slot?: StatusSlot;
    /** Hard text cap in terminal cells, clamped by the host to 1..32. Default 16. */
    maxCells?: number;
    /** Hide the field below this terminal width, clamped to 0..400. Default 0. */
    minColumns?: number;
    /** Show the hover detail line. Default true. */
    showDetail?: boolean;
    /** Colour the live value by speed (>=50 success, >=20 accent, else warning). Default true. */
    colorBySpeed?: boolean;
};
export declare const Config: Schemastery<Config>;
/**
 * Wire the token-speed plugin.
 * @param ctx - Cordis context (session services and optional TUI seams).
 * @param config - Validated plugin config (schema defaults applied).
 */
export declare function apply(ctx: Context, config?: Config): void;
//# sourceMappingURL=index.d.ts.map