import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply, inject, name } from '../lib/types/index.js'

function createHarness(options = {}) {
  const listeners = new Map()
  const cleanups = []
  const writes = []
  let token = 0
  let inFlight = 0
  let field

  const status = 'status' in options ? options.status : {
    setField(key, text, fieldOptions, identity) {
      const mine = ++token
      inFlight = mine
      field = { key, text, options: fieldOptions, identity, token: mine }
      const handle = () => {
        handle.calls += 1
        if (inFlight === mine) field = undefined
      }
      handle.calls = 0
      writes.push({ key, text, options: fieldOptions, identity, handle })
      return handle
    },
  }

  const ctx = {
    get(serviceName) {
      return serviceName === 'tuiStatus' ? status : undefined
    },
    on(eventName, listener) {
      let list = listeners.get(eventName)
      if (list === undefined) {
        list = []
        listeners.set(eventName, list)
      }
      list.push(listener)
      return () => {}
    },
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
  }

  return {
    ctx,
    writes,
    emit(eventName, ...args) {
      for (const listener of listeners.get(eventName) ?? []) listener(...args)
    },
    listenerCount(eventName) {
      return (listeners.get(eventName) ?? []).length
    },
    get field() {
      return field
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
  }
}

function makeSession(id, header = {}) {
  return { id, header: { id, ...header } }
}

function makeAgent(session) {
  return { session }
}

function sessionEvent(harness, session, type, time, data) {
  harness.emit('session/event', session, { type, seq: 1, time, data })
}

function startTurn(harness, session, turn, time) {
  sessionEvent(harness, session, 'turn/start', time, { turn })
}

function startStep(harness, session, turn, step, time) {
  sessionEvent(harness, session, 'step/start', time, { turn, step })
}

function assistantMessage(harness, session, turn, step, time, outputTokens) {
  sessionEvent(harness, session, 'assistant/message', time, {
    turn,
    step,
    message: { role: 'assistant', content: [] },
    stream: [],
    ...(outputTokens === undefined ? {} : { usage: { inputTokens: 10, outputTokens } }),
  })
}

function endTurn(harness, session, turn, time) {
  sessionEvent(harness, session, 'turn/end', time, { turn, reason: 'completed' })
}

function emitFrame(harness, agent, frame) {
  harness.emit('agent/assistant-stream', { agent, frame })
}

function textChunk(harness, agent, { attemptId = 'a1', revision, time, text, index = 0 }) {
  emitFrame(harness, agent, {
    type: 'chunk',
    attemptId,
    revision,
    index,
    time,
    chunk: { type: 'text-delta', index: 0, text },
  })
}

test('name and activation: placeholder field is resident immediately', () => {
  assert.equal(name, 'token-speed')
  assert.deepEqual([...inject], ['tuiStatus'])
  const harness = createHarness()
  apply(harness.ctx, {})

  assert.equal(harness.writes.length, 1)
  const [first] = harness.writes
  assert.equal(first.key, 'token-speed:rate')
  assert.equal(first.text, '— tok/s')
  assert.equal(first.identity, harness.ctx)
  assert.deepEqual(first.options, {
    slot: 'right-head',
    tone: 'dim',
    maxCells: 16,
    minColumns: 0,
    detail: 'waiting for model output',
  })
  assert.equal(harness.field.text, '— tok/s')
})

test('live estimate, throttled refresh, usage settlement, idle freeze, cleanup', () => {
  const harness = createHarness()
  const session = makeSession('s1')
  const agent = makeAgent(session)
  apply(harness.ctx, {})

  startTurn(harness, session, 1, 0)
  startStep(harness, session, 1, 1, 10)
  emitFrame(harness, agent, { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  assert.equal(harness.writes.length, 1) // placeholder payload unchanged

  textChunk(harness, agent, { revision: 2, time: 1000, text: 'a'.repeat(40) }) // 10 tokens, first
  assert.equal(harness.writes.length, 1)

  textChunk(harness, agent, { revision: 3, time: 1600, text: 'b'.repeat(40) }) // +10: 20/0.6s
  assert.equal(harness.writes.length, 2)
  assert.equal(harness.field.text, '~33 tok/s')
  assert.equal(harness.field.options.tone, 'accent')
  assert.match(harness.field.options.detail, /^live estimate · 20 output tokens \/ 0\.6s decode/)

  textChunk(harness, agent, { revision: 4, time: 1700, text: 'c'.repeat(40) }) // inside 500ms throttle
  assert.equal(harness.writes.length, 2)

  textChunk(harness, agent, { revision: 5, time: 2200, text: 'd'.repeat(80) }) // +20: 50/1.2s
  assert.equal(harness.writes.length, 3)
  assert.equal(harness.field.text, '~42 tok/s')
  assert.match(harness.field.options.detail, /^live estimate · 50 output tokens \/ 1\.2s decode/)

  assistantMessage(harness, session, 1, 1, 2500, 300) // 300/1.5s = 200
  assert.equal(harness.writes.length, 4)
  assert.equal(harness.field.text, '200 tok/s')
  assert.equal(harness.field.options.tone, 'success')
  assert.match(harness.field.options.detail, /^usage · turn 1 · 300 output tokens \/ 1\.5s decode/)

  // Committed end frame and step/end do not disturb the settled reading.
  emitFrame(harness, agent, {
    type: 'end',
    attemptId: 'a1',
    revision: 6,
    index: 4,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 },
  })
  sessionEvent(harness, session, 'step/end', 2501, { turn: 1, step: 1 })
  assert.equal(harness.writes.length, 4)

  endTurn(harness, session, 1, 3000)
  assert.equal(harness.writes.length, 5)
  assert.equal(harness.field.text, '200 tok/s')
  assert.equal(harness.field.options.tone, 'dim')
  assert.equal(
    harness.field.options.detail,
    'last turn 1 · 300 output tokens / 1.5s decode · tool time excluded',
  )

  // Each refresh swapped its registration; every old handle was disposed once.
  for (const write of harness.writes.slice(0, -1)) assert.equal(write.handle.calls, 1)
  assert.equal(harness.writes.at(-1).handle.calls, 0)

  harness.dispose()
  assert.equal(harness.field, undefined)
  assert.equal(harness.writes.at(-1).handle.calls, 1)
})

test('revision dedupe and abandoned attempts revert to the previous completed reading', () => {
  const harness = createHarness()
  const session = makeSession('s1')
  const agent = makeAgent(session)
  apply(harness.ctx, {})

  // Turn 1: 100 tokens over 1s -> idle 100 tok/s.
  startTurn(harness, session, 1, 0)
  startStep(harness, session, 1, 1, 0)
  emitFrame(harness, agent, { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  textChunk(harness, agent, { revision: 2, time: 1000, text: 'x'.repeat(40) })
  textChunk(harness, agent, { revision: 3, time: 2000, text: 'y'.repeat(360) }) // +90
  assistantMessage(harness, session, 1, 1, 2000, 100)
  emitFrame(harness, agent, {
    type: 'end', attemptId: 'a1', revision: 4, index: 2,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 },
  })
  endTurn(harness, session, 1, 2100)
  assert.equal(harness.field.text, '100 tok/s')
  assert.equal(harness.field.options.tone, 'dim')

  // Turn 2: a retried attempt produces a live estimate once decoding passes 500ms.
  startTurn(harness, session, 2, 3000)
  startStep(harness, session, 2, 1, 3000)
  emitFrame(harness, agent, { type: 'start', attemptId: 'b1', revision: 5, turn: 2, step: 1 })
  textChunk(harness, agent, { attemptId: 'b1', revision: 6, time: 4000, text: 'z'.repeat(40) }) // first token
  assert.equal(harness.field.text, '100 tok/s') // still the completed reading
  textChunk(harness, agent, { attemptId: 'b1', revision: 7, time: 4700, text: 'z'.repeat(40) }) // 20/0.7s
  const settledCount = harness.writes.length
  assert.equal(harness.field.text, '~29 tok/s')
  assert.equal(harness.field.options.tone, 'accent')

  // Duplicate/stale revisions are dropped.
  const before = harness.field.text
  textChunk(harness, agent, { attemptId: 'b1', revision: 7, time: 6000, text: 'q'.repeat(4000) })
  textChunk(harness, agent, { attemptId: 'b1', revision: 2, time: 6000, text: 'q'.repeat(4000) })
  assert.equal(harness.field.text, before)
  assert.equal(harness.writes.length, settledCount)

  // Abandoned attempt drops its estimate and restores the completed value.
  emitFrame(harness, agent, {
    type: 'end', attemptId: 'b1', revision: 8, index: 2, outcome: { kind: 'abandoned' },
  })
  assert.equal(harness.field.text, '100 tok/s')
  assert.equal(harness.field.options.tone, 'dim')
  assert.match(harness.field.options.detail, /^last turn 1/)
  assert.ok(harness.writes.length > settledCount)
})

test('subagent sessions and streams never drive the footer', () => {
  const harness = createHarness()
  apply(harness.ctx, {})

  const subagent = makeSession('sub', { origin: 'subagent', delegationDepth: 1 })
  const subAgent = makeAgent(subagent)
  startTurn(harness, subagent, 1, 0)
  startStep(harness, subagent, 1, 1, 0)
  emitFrame(harness, subAgent, { type: 'start', attemptId: 's1', revision: 1, turn: 1, step: 1 })
  textChunk(harness, subAgent, { attemptId: 's1', revision: 2, time: 1000, text: 'a'.repeat(400) })
  assistantMessage(harness, subagent, 1, 1, 1500, 999)
  endTurn(harness, subagent, 1, 1600)
  assert.equal(harness.writes.length, 1)
  assert.equal(harness.field.text, '— tok/s')

  const nested = makeSession('nested', { delegationDepth: 2 })
  startTurn(harness, nested, 1, 2000)
  assert.equal(harness.writes.length, 1)

  // A top-level session still works afterwards.
  const main = makeSession('main')
  const mainAgent = makeAgent(main)
  startTurn(harness, main, 1, 3000)
  startStep(harness, main, 1, 1, 3000)
  emitFrame(harness, mainAgent, { type: 'start', attemptId: 'm1', revision: 1, turn: 1, step: 1 })
  textChunk(harness, mainAgent, { attemptId: 'm1', revision: 2, time: 4000, text: 'a'.repeat(40) })
  textChunk(harness, mainAgent, { attemptId: 'm1', revision: 3, time: 4700, text: 'a'.repeat(40) })
  assert.equal(harness.field.text, '~29 tok/s')
})

test('session switching, estimated fallback without usage, and disposal reset', () => {
  const harness = createHarness()
  apply(harness.ctx, {})

  const first = makeSession('first')
  startTurn(harness, first, 1, 0)
  startStep(harness, first, 1, 1, 0)
  emitFrame(harness, makeAgent(first), { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
  textChunk(harness, makeAgent(first), { attemptId: 'a1', revision: 2, time: 1000, text: 'a'.repeat(400) })
  // No usage reported: fallback to the local estimate, marked with a tilde.
  assistantMessage(harness, first, 1, 1, 2000, undefined)
  assert.equal(harness.field.text, '~100 tok/s')
  assert.equal(harness.field.options.tone, 'success')
  endTurn(harness, first, 1, 2100)
  assert.equal(harness.field.text, '~100 tok/s')
  assert.equal(harness.field.options.tone, 'dim')
  assert.match(harness.field.options.detail, /^last turn 1 · estimated/)

  // A different top-level session takes over immediately with its own reading.
  const second = makeSession('second')
  startTurn(harness, second, 1, 5000)
  assert.equal(harness.field.text, '— tok/s')
  assert.equal(harness.field.options.tone, 'dim')

  startStep(harness, second, 1, 1, 5000)
  const secondAgent = makeAgent(second)
  emitFrame(harness, secondAgent, { type: 'start', attemptId: 'b1', revision: 1, turn: 1, step: 1 })
  textChunk(harness, secondAgent, { attemptId: 'b1', revision: 2, time: 6000, text: 'b'.repeat(40) })
  textChunk(harness, secondAgent, { attemptId: 'b1', revision: 3, time: 6700, text: 'b'.repeat(40) })
  assert.equal(harness.field.text, '~29 tok/s')

  // Disposing the displayed session returns the field to the placeholder.
  harness.emit('session/disposed', second)
  assert.equal(harness.field.text, '— tok/s')
  assert.equal(harness.field.options.detail, 'waiting for model output')
})

test('config fallbacks: invalid slot, clamped bounds, disabled detail and colour', () => {
  const harness = createHarness()
  apply(harness.ctx, {
    slot: 'somewhere-else',
    maxCells: 999,
    minColumns: -20,
    showDetail: false,
    colorBySpeed: false,
  })
  assert.equal(harness.writes.length, 1)
  const [first] = harness.writes
  assert.equal(first.options.slot, 'right-head')
  assert.equal(first.options.maxCells, 32)
  assert.equal(first.options.minColumns, 0)
  assert.equal('detail' in first.options, false)
  assert.equal(first.options.tone, 'dim')
})

test('missing tuiStatus or setField leaves the plugin inert', () => {
  for (const status of [undefined, {}]) {
    const harness = createHarness({ status })
    assert.doesNotThrow(() => apply(harness.ctx, {}))
    assert.equal(harness.writes.length, 0)
    assert.equal(harness.listenerCount('session/event'), 0)
    assert.equal(harness.listenerCount('agent/assistant-stream'), 0)
    assert.doesNotThrow(() => harness.dispose())
  }
})


test('cold start: plugin waits for a late tuiStatus service instead of going inert', async () => {
  const writes = []
  const status = {
    setField(key, text, options, identity) {
      writes.push({ key, text, options, identity })
      return () => {}
    },
  }
  const ctx = new Context()
  ctx.plugin({ name, inject, apply }, {})
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(writes.length, 0) // pending: no service yet, apply has not run

  await ctx.provide('tuiStatus', status)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(writes.length, 1)
  assert.equal(writes[0].key, 'token-speed:rate')
  assert.equal(writes[0].text, '— tok/s')
  await ctx.fiber.dispose()
})
