import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMPTY_READING,
  EMPTY_SPEED_TEXT,
  SessionSpeedMeter,
  estimateTokensFraction,
  formatSpeedDetail,
  formatSpeedText,
  toneForReading,
  validOutputTokens,
} from '../lib/types/token-speed.js'

const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} !≈ ${expected}`)
}

test('estimateTokensFraction: script-weighted, additive, code-point aware', () => {
  assert.equal(estimateTokensFraction(''), 0)
  close(estimateTokensFraction('abcdefgh'), 2)
  close(estimateTokensFraction('你好'), 2 / 1.4)
  close(estimateTokensFraction('é'), 0.5)
  close(estimateTokensFraction('😀'), 0.5)
  close(
    estimateTokensFraction('abc') + estimateTokensFraction('你好x'),
    estimateTokensFraction('abc你好x'),
  )
})

test('formatting: placeholder, live tilde, rounding, tone thresholds, detail', () => {
  assert.equal(formatSpeedText(EMPTY_READING), EMPTY_SPEED_TEXT)
  const reading = (phase, speed, estimated = false) => ({
    phase,
    speed,
    outputTokens: 100,
    decodeMs: 2000,
    estimated,
    turn: 3,
  })

  assert.equal(formatSpeedText(reading('live', 42.4, true)), '~42 tok/s')
  assert.equal(formatSpeedText(reading('live', 7.34, true)), '~7.3 tok/s')
  assert.equal(formatSpeedText(reading('live', 9.96, true)), '~10 tok/s')
  assert.equal(formatSpeedText(reading('measured', 123.6)), '124 tok/s')
  assert.equal(formatSpeedText(reading('idle', 50)), '50 tok/s')

  assert.equal(toneForReading(reading('live', 50), true), 'success')
  assert.equal(toneForReading(reading('measured', 20), true), 'accent')
  assert.equal(toneForReading(reading('live', 19.9), true), 'warning')
  assert.equal(toneForReading(reading('idle', 80), true), 'dim')
  assert.equal(toneForReading(reading('live', 80), false), 'dim')
  assert.equal(toneForReading(EMPTY_READING, true), 'dim')

  assert.equal(formatSpeedDetail(EMPTY_READING), 'waiting for model output')
  assert.equal(
    formatSpeedDetail(reading('live', 42, true)),
    'live estimate · 100 output tokens / 2.0s decode · tool time excluded',
  )
  assert.match(formatSpeedDetail(reading('measured', 42)), /^usage · turn 3 · 100 output tokens \/ 2\.0s decode/)
  assert.match(formatSpeedDetail(reading('measured', 42, true)), /^estimated · turn 3/)
  assert.match(formatSpeedDetail(reading('idle', 42)), /^last turn 3 · 100 output tokens/)
  assert.match(formatSpeedDetail(reading('idle', 42, true)), /^last turn 3 · estimated/)
  for (const phase of ['empty', 'live', 'measured', 'idle']) {
    assert.ok(formatSpeedDetail(reading(phase, phase === 'empty' ? undefined : 42)).length <= 160)
  }
})

test('validOutputTokens rejects unusable values', () => {
  assert.equal(validOutputTokens(0), 0)
  assert.equal(validOutputTokens(12), 12)
  assert.equal(validOutputTokens(-1), undefined)
  assert.equal(validOutputTokens(Number.NaN), undefined)
  assert.equal(validOutputTokens(Number.POSITIVE_INFINITY), undefined)
  assert.equal(validOutputTokens('12'), undefined)
  assert.equal(validOutputTokens(undefined), undefined)
})

test('meter: live sample waits for 500ms, settles with usage, accumulates multi-step turns', () => {
  const meter = new SessionSpeedMeter()
  assert.deepEqual(meter.reading, EMPTY_READING)

  meter.startTurn(1)
  meter.startStep(1, 1)
  assert.equal(meter.chunk(1, 1, 1000, 10), undefined) // first token
  assert.equal(meter.chunk(1, 1, 1400, 20), undefined) // 400ms: too short
  const live = meter.chunk(1, 1, 1601, 20) // 601ms, 50 tokens
  assert.equal(live.reading.phase, 'live')
  assert.equal(live.reading.outputTokens, 50)
  close(live.reading.speed, 50 / 0.601)
  assert.equal(live.reading.estimated, true)
  assert.equal(live.force, true)

  const again = meter.chunk(1, 1, 1602, 1)
  assert.equal(again.force, false)

  // Idempotent step announcement must not discard the in-flight estimate.
  const reannounced = meter.startStep(1, 1)
  assert.equal(reannounced.changed, false)
  close(meter.reading.speed, 51 / 0.602)

  const settled = meter.settleStep(1, 1, 2600, 600)
  assert.equal(settled.reading.phase, 'measured')
  assert.equal(settled.reading.outputTokens, 600)
  assert.equal(settled.reading.decodeMs, 1600)
  assert.equal(settled.reading.speed, 375)
  assert.equal(settled.reading.estimated, false)
  assert.equal(meter.openStep, undefined)

  // Step 2: live shows the turn total, usage settles the accumulated ratio.
  meter.startStep(1, 2)
  assert.equal(meter.reading.speed, 375)
  assert.equal(meter.chunk(1, 2, 3000, 10), undefined)
  const live2 = meter.chunk(1, 2, 3700, 40)
  assert.equal(live2.reading.phase, 'live')
  assert.equal(live2.reading.outputTokens, 650)
  assert.equal(live2.reading.decodeMs, 2300)
  close(live2.reading.speed, 650 / 2.3)

  const settled2 = meter.settleStep(1, 2, 4000, 700)
  assert.equal(settled2.reading.outputTokens, 1300)
  assert.equal(settled2.reading.decodeMs, 2600)
  assert.equal(settled2.reading.speed, 500)

  const ended = meter.endTurn(1)
  assert.equal(ended.reading.phase, 'idle')
  assert.equal(ended.reading.speed, 500)
  assert.equal(ended.reading.outputTokens, 1300)
  assert.equal(ended.reading.decodeMs, 2600)
  assert.equal(ended.reading.turn, 1)
  assert.equal(ended.reading.step, undefined)
  assert.equal(ended.force, true)

  // A new turn keeps the previous completed value visible until it samples.
  const next = meter.startTurn(2)
  assert.equal(next.reading.phase, 'idle')
  assert.equal(next.reading.speed, 500)
  assert.equal(next.changed, false)
})

test('meter: missing usage falls back to the local estimate and is marked estimated', () => {
  const meter = new SessionSpeedMeter()
  meter.startTurn(1)
  meter.startStep(1, 1)
  meter.chunk(1, 1, 0, 10)
  meter.chunk(1, 1, 1001, 1000)
  const settled = meter.settleStep(1, 1, 2000, undefined)
  assert.equal(settled.reading.phase, 'measured')
  assert.equal(settled.reading.outputTokens, 1010)
  assert.equal(settled.reading.decodeMs, 2000)
  assert.equal(settled.reading.speed, 505)
  assert.equal(settled.reading.estimated, true)
  assert.equal(formatSpeedText(settled.reading), '~505 tok/s')
})

test('meter: unmeasurable steps and failed attempts keep the previous reading', () => {
  const meter = new SessionSpeedMeter()
  meter.startTurn(1)
  meter.startStep(1, 1)
  meter.chunk(1, 1, 0, 100)
  // Settled before 500ms: no sample.
  const short = meter.settleStep(1, 1, 400, 50)
  assert.equal(short.changed, false)
  assert.equal(meter.reading.phase, 'empty')
  assert.equal(meter.endTurn(1).reading.phase, 'empty')

  // Produce a completed 100 tok/s reading (100 tokens over 1000ms).
  meter.startTurn(2)
  meter.startStep(2, 1)
  meter.chunk(2, 1, 1000, 10)
  meter.chunk(2, 1, 2000, 90)
  const measured = meter.settleStep(2, 1, 2000, 100)
  assert.equal(measured.reading.speed, 100)
  assert.equal(meter.endTurn(2).reading.phase, 'idle')

  // A new turn that only yields a live estimate reverts to the last completed.
  meter.startTurn(3)
  meter.startStep(3, 1)
  meter.chunk(3, 1, 3000, 10)
  meter.chunk(3, 1, 3600, 50)
  assert.equal(meter.reading.phase, 'live')
  const failed = meter.failStep(3, 1)
  assert.equal(failed.reading.phase, 'idle')
  assert.equal(failed.reading.speed, 100)
  assert.equal(failed.reading.turn, 2)

  // endStep discards an unsettled estimate the same way.
  meter.startStep(3, 2)
  meter.chunk(3, 2, 4000, 10)
  meter.chunk(3, 2, 4600, 50)
  assert.equal(meter.reading.phase, 'live')
  assert.equal(meter.endStep(3, 2).reading.phase, 'idle')
  assert.equal(meter.reading.speed, 100)
})

test('meter: unknown or mismatched events are ignored', () => {
  const meter = new SessionSpeedMeter()
  assert.equal(meter.endTurn(1), undefined)
  assert.equal(meter.failStep(1, 1), undefined)
  assert.equal(meter.settleStep(1, 1, 1000, 10), undefined)
  assert.equal(meter.chunk(1, 1, 1000, 10), undefined)

  meter.startTurn(1)
  meter.startStep(1, 1)
  assert.equal(meter.chunk(1, 2, 1000, 10), undefined)
  assert.equal(meter.chunk(2, 1, 1000, 10), undefined)
  assert.equal(meter.chunk(1, 1, 1000, 0), undefined)
  assert.equal(meter.settleStep(1, 2, 2000, 10), undefined)
  assert.equal(meter.endTurn(2), undefined)
  assert.equal(meter.failStep(2, 1), undefined)
  assert.equal(meter.openStep.step, 1)
})
