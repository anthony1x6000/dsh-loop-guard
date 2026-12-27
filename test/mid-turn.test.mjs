import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function toolCall(seq, turn, step, toolName, args) {
  return {
    seq,
    type: 'tool/call',
    data: {
      turn,
      step,
      callId: `call-${seq}`,
      name: toolName,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  }
}

function makeHost({ status = 'running', hasAgents = true } = {}) {
  const handlers = new Map()
  const logs = { warn: [] }
  const cancels = []
  const agent = {
    id: 's1',
    status,
    cancel(cause, options) {
      cancels.push({ cause, options })
      agent.status = 'idle'
    },
  }
  const ctx = {
    logger: { warn: (...args) => logs.warn.push(args.map(String).join(' ')) },
    get(key) {
      if (key === 'agents' && hasAgents) return { get: id => (id === 's1' ? agent : undefined) }
      return undefined
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
  }
  const emitSessionEvent = async (session, event) => {
    for (const handler of handlers.get('session/event') ?? []) {
      await handler(session, event)
    }
    await new Promise(resolve => queueMicrotask(resolve))
    await new Promise(resolve => queueMicrotask(resolve))
  }
  const preStep = async (payload) => {
    const handler = [...(handlers.get('agent/pre-step') ?? [])][0]
    assert.ok(handler, 'an agent/pre-step handler is registered')
    return handler(payload, async () => ({ kind: 'enter', messages: [] }))
  }
  return { ctx, handlers, logs, cancels, agent, emitSessionEvent, preStep }
}

function makeSession(events, overrides = {}) {
  return {
    id: 's1',
    header: { id: 's1' },
    seq: events.length,
    async readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      return events.slice(fromSeq, toSeqExclusive)
    },
    ...overrides,
  }
}

const dateCall = (seq, turn = 22) => toolCall(seq, turn, 1, 'bash', {
  command: 'date +%H:%M',
  description: 'Check current time',
})

const cronSearch = (seq, turn = 22) => toolCall(seq, turn, 1, 'ToolSearch', {
  query: 'select:CronList',
})

test('session/event cancels a single-step turn on consecutive identical tool calls', async () => {
  const host = makeHost()
  apply(host.ctx)
  const events = [dateCall(0), dateCall(1), dateCall(2)]
  const session = makeSession(events)

  let syncCancelCount = 0
  for (const handler of host.handlers.get('session/event') ?? []) {
    handler(session, events[2])
    syncCancelCount = host.cancels.length
  }
  assert.equal(syncCancelCount, 0, 'cancel runs after the synchronous session.append frame unwinds')

  await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.cancels.length, 1)
  assert.equal(host.cancels[0].cause.kind, 'hook')
  assert.match(host.cancels[0].cause.reason, /blocked turn 22 in session "s1"/)
  assert.match(host.cancels[0].cause.reason, /3 consecutive identical bash calls/)
  assert.deepEqual(host.cancels[0].options, { keepInbox: true })
  assert.equal(host.logs.warn.length, 1)
})

test('session/event cancels a single-step turn on an interleaved two-call loop', async () => {
  const host = makeHost()
  apply(host.ctx)
  const events = [
    dateCall(0),
    cronSearch(1),
    dateCall(2),
    dateCall(3),
    cronSearch(4),
    dateCall(5),
  ]
  await host.emitSessionEvent(makeSession(events), events[5])
  assert.equal(host.cancels.length, 1)
  assert.equal(host.cancels[0].cause.kind, 'hook')
  assert.match(host.cancels[0].cause.reason, /4 identical bash calls in the last 6 calls/)
  assert.deepEqual(host.cancels[0].options, { keepInbox: true })
})

test('agent/pre-step blocks an interleaved two-call cycle', async () => {
  const host = makeHost()
  apply(host.ctx)
  const events = [
    dateCall(0, 1),
    cronSearch(1, 1),
    dateCall(2, 1),
    cronSearch(3, 1),
    dateCall(4, 1),
    cronSearch(5, 1),
  ]
  const decision = await host.preStep({ agent: { id: 's1', session: makeSession(events) }, turn: 1, messages: [] })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /3 identical (bash|ToolSearch) calls in the last 6 calls/)
})

test('varied commands reading the same file do not trigger the interleaved guard', async () => {
  const host = makeHost()
  apply(host.ctx)
  const events = [
    toolCall(0, 1, 1, 'bash', { command: 'render --pass a' }),
    toolCall(1, 1, 2, 'read', { file_path: '.tmp/sheet.png' }),
    toolCall(2, 1, 3, 'bash', { command: 'render --pass b' }),
    toolCall(3, 1, 4, 'read', { file_path: '.tmp/sheet.png' }),
    toolCall(4, 1, 5, 'bash', { command: 'render --pass c' }),
    toolCall(5, 1, 6, 'read', { file_path: '.tmp/sheet.png' }),
  ]
  const decision = await host.preStep({ agent: { id: 's1', session: makeSession(events) }, turn: 1, messages: [] })
  assert.equal(decision.kind, 'enter')
})

test('interleaved detection does not span a human message or earlier turn', async () => {
  const host = makeHost()
  apply(host.ctx)
  const acrossHuman = [
    dateCall(0, 1),
    cronSearch(1, 1),
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
    dateCall(3, 1),
    cronSearch(4, 1),
    dateCall(5, 1),
    cronSearch(6, 1),
  ]
  const first = await host.preStep({ agent: { id: 's1', session: makeSession(acrossHuman) }, turn: 1, messages: [] })
  assert.equal(first.kind, 'enter')

  const acrossTurn = [
    dateCall(0, 1),
    cronSearch(1, 1),
    dateCall(2, 2),
    cronSearch(3, 2),
    dateCall(4, 2),
    cronSearch(5, 2),
  ]
  const second = await host.preStep({ agent: { id: 's1', session: makeSession(acrossTurn) }, turn: 2, messages: [] })
  assert.equal(second.kind, 'enter')
})

test('session/event ignores non-calls, ignored tools, idle agents, and missing agents service', async () => {
  const events = [dateCall(0), dateCall(1), dateCall(2)]
  const session = makeSession(events)

  const idle = makeHost({ status: 'idle' })
  apply(idle.ctx)
  await idle.emitSessionEvent(session, events[2])
  assert.equal(idle.cancels.length, 0)

  const noAgents = makeHost({ hasAgents: false })
  apply(noAgents.ctx)
  await noAgents.emitSessionEvent(session, events[2])
  assert.equal(noAgents.cancels.length, 0)

  const otherEvent = makeHost()
  apply(otherEvent.ctx)
  await otherEvent.emitSessionEvent(session, { seq: 3, type: 'tool/result', data: { turn: 22 } })
  assert.equal(otherEvent.cancels.length, 0)

  const ignored = makeHost()
  apply(ignored.ctx)
  const ignoredEvents = [0, 1, 2].map(i => toolCall(i, 22, 1, 'job_output', { job_id: 'j1' }))
  await ignored.emitSessionEvent(makeSession(ignoredEvents), ignoredEvents[2])
  assert.equal(ignored.cancels.length, 0)
})

test('session/event fails open and warns when the session log cannot be read', async () => {
  const host = makeHost()
  apply(host.ctx)
  const events = [dateCall(0), dateCall(1), dateCall(2)]
  const session = makeSession(events, {
    async readEvents() {
      throw new Error('log unavailable')
    },
  })
  await host.emitSessionEvent(session, events[2])
  assert.equal(host.cancels.length, 0)
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /log unavailable/)
})
