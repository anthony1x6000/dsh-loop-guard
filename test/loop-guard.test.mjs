import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  DEFAULT_IGNORE_TOOLS,
  fingerprint,
  findRepeatStreak,
  inject,
  name,
  normalizeConfig,
  SCAN_WINDOW,
} from '../index.js'

function fakeHost() {
  const handlers = new Map()
  const logs = { warn: [], info: [] }
  const ctx = {
    logger: {
      warn: (...args) => logs.warn.push(args.map(String).join(' ')),
      info: (...args) => logs.info.push(args.map(String).join(' ')),
    },
    on(event, handler) {
      const set = handlers.get(event) ?? new Set()
      handlers.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
  }
  const preStep = async (payload) => {
    const handler = [...(handlers.get('agent/pre-step') ?? [])][0]
    assert.ok(handler, 'an agent/pre-step handler is registered')
    let nextCalled = 0
    const downstream = { kind: 'enter', messages: payload.messages ?? [] }
    const next = async () => {
      nextCalled += 1
      return downstream
    }
    const decision = await handler(payload, next)
    return { decision, nextCalled, downstream }
  }
  return { ctx, logs, handlers, preStep }
}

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

function makeSession(events, overrides = {}) {
  const calls = []
  const session = {
    id: 's1',
    header: { id: 's1' },
    seq: events.length,
    calls,
    async readEvents(fromSeq = 0, toSeqExclusive = events.length) {
      calls.push(fromSeq)
      return events.slice(fromSeq, toSeqExclusive)
    },
    ...overrides,
  }
  return session
}

function makePayload(session, { turn = 1, messages = [] } = {}) {
  return {
    agent: { id: 's1', session },
    messages,
    turn,
    step: 1,
    signal: new AbortController().signal,
    modelSelection: {},
  }
}

function setup(config = {}) {
  const host = fakeHost()
  apply(host.ctx, config)
  return host
}

const repeated = (count, args = { command: 'echo probe' }, toolName = 'bash', turn = 1) =>
  Array.from({ length: count }, (_, index) => toolCall(index, turn, index + 1, toolName, args))

test('the plugin exports its name and registers without required services', () => {
  assert.equal(name, 'loop-guard')
  assert.ok(Array.isArray(inject))
})

test('normalizeConfig applies defaults and copies the ignore list', () => {
  const settings = normalizeConfig()
  assert.equal(settings.enabled, true)
  assert.equal(settings.maxRepeats, 3)
  assert.equal(settings.normalizeNumbers, true)
  assert.deepEqual(settings.ignoreTools, [...DEFAULT_IGNORE_TOOLS])
  assert.ok(DEFAULT_IGNORE_TOOLS.includes('job_output'))
  assert.ok(DEFAULT_IGNORE_TOOLS.includes('todo_write'))
  assert.notEqual(settings.ignoreTools, DEFAULT_IGNORE_TOOLS)
})

test('normalizeConfig rejects invalid values at load', () => {
  assert.throws(() => normalizeConfig(null), /config must be an object/)
  assert.throws(() => normalizeConfig([]), /config must be an object/)
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled/)
  assert.throws(() => normalizeConfig({ maxRepeats: 1 }), /maxRepeats/)
  assert.throws(() => normalizeConfig({ maxRepeats: 2.5 }), /maxRepeats/)
  assert.throws(() => normalizeConfig({ ignoreTools: ['ok', 3] }), /ignoreTools/)
  assert.throws(() => normalizeConfig({ ignoreTools: [''] }), /ignoreTools/)
  assert.throws(() => normalizeConfig({ normalizeNumbers: 1 }), /normalizeNumbers/)
})

test('fingerprint ignores property order and normalizes identifier digits', () => {
  const first = fingerprint('bash', '{"command":"run probe-ul12.json","label":"ul12"}')
  const reordered = fingerprint('bash', '{"label":"ul12","command":"run probe-ul12.json"}')
  const renumbered = fingerprint('bash', '{"command":"run probe-ul13.json","label":"ul13"}')
  assert.equal(first, reordered)
  assert.equal(first, renumbered)
  assert.notEqual(first, fingerprint('bash', '{"command":"run other.json","label":"ul12"}'))
  assert.notEqual(first, fingerprint('read_image', '{"command":"run probe-ul12.json","label":"ul12"}'))
})

test('fingerprint keeps standalone numeric values distinct even with normalization on', () => {
  const first = fingerprint('bash', '{"command":"run","width":1440}')
  const second = fingerprint('bash', '{"command":"run","width":1441}')
  assert.notEqual(first, second)
  assert.notEqual(
    fingerprint('bash', '{"command":"run probe-ul12.json"}', false),
    fingerprint('bash', '{"command":"run probe-ul13.json"}', false),
  )
})

test('fingerprint falls back to raw text for malformed arguments', () => {
  assert.notEqual(fingerprint('bash', '{broken a'), fingerprint('bash', '{broken b'))
  assert.equal(fingerprint('bash', '{broken a'), fingerprint('bash', '{broken a'))
})

test('the third identical call blocks the next step without a model request', async () => {
  const host = setup()
  const session = makeSession(repeated(3))
  const { decision, nextCalled } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(nextCalled, 0)
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /blocked turn 1 in session "s1"/)
  assert.match(host.logs.warn[0], /3 consecutive identical bash calls/)
})

test('fewer repeats enter the step and return the downstream decision', async () => {
  const host = setup()
  const session = makeSession(repeated(2))
  const payload = makePayload(session)
  const { decision, nextCalled, downstream } = await host.preStep(payload)
  assert.deepEqual(decision, downstream)
  assert.equal(nextCalled, 1)
  assert.equal(host.logs.warn.length, 0)
})

test('a different call resets the run', async () => {
  const host = setup()
  const argsA = { command: 'echo a' }
  const argsB = { command: 'echo b' }
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', argsA),
    toolCall(1, 1, 2, 'bash', argsA),
    toolCall(2, 1, 3, 'bash', argsB),
  ])
  const { decision, nextCalled } = await host.preStep(makePayload(session))
  assert.equal(decision.kind, 'enter')
  assert.equal(nextCalled, 1)

  const host2 = setup()
  const alternating = makeSession([
    toolCall(0, 1, 1, 'bash', argsA),
    toolCall(1, 1, 2, 'bash', argsB),
    toolCall(2, 1, 3, 'bash', argsA),
  ])
  const result = await host2.preStep(makePayload(alternating))
  assert.equal(result.decision.kind, 'enter')
  assert.equal(result.nextCalled, 1)
})

test('a different tool name resets the run', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    toolCall(1, 1, 2, 'bash', { command: 'echo a' }),
    toolCall(2, 1, 3, 'read_image', { command: 'echo a' }),
    toolCall(3, 1, 4, 'bash', { command: 'echo a' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.equal(decision.kind, 'enter')
})

test('renumbered probes count as the same call when normalization is enabled', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'run probe-ul11.json', label: 'ul11' }),
    toolCall(1, 1, 2, 'bash', { command: 'run probe-ul12.json', label: 'ul12' }),
    toolCall(2, 1, 3, 'bash', { command: 'run probe-ul13.json', label: 'ul13' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })

  const host2 = setup({ normalizeNumbers: false })
  const result = await host2.preStep(makePayload(session))
  assert.equal(result.decision.kind, 'enter', 'without normalization, renumbered probes are distinct calls')
})

test('standalone numbers changing between calls do not trigger a block', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'run', width: 1440 }),
    toolCall(1, 1, 2, 'bash', { command: 'run', width: 1441 }),
    toolCall(2, 1, 3, 'bash', { command: 'run', width: 1442 }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.equal(decision.kind, 'enter')
})

test('ignored tools neither count nor break a run', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    toolCall(1, 1, 2, 'job_output', { job_id: 'job-1' }),
    toolCall(2, 1, 3, 'bash', { command: 'echo a' }),
    toolCall(3, 1, 4, 'job_output', { job_id: 'job-2' }),
    toolCall(4, 1, 5, 'bash', { command: 'echo a' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })

  const host2 = setup()
  const waits = makeSession(Array.from({ length: 5 }, (_, index) =>
    toolCall(index, 1, index + 1, 'job_output', { job_id: 'same-job' })))
  const result = await host2.preStep(makePayload(waits))
  assert.equal(result.decision.kind, 'enter')
})

test('an explicit ignoreTools override controls transparency', async () => {
  const host = setup({ ignoreTools: [] })
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    toolCall(1, 1, 2, 'job_output', { job_id: 'job-1' }),
    toolCall(2, 1, 3, 'bash', { command: 'echo a' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.equal(decision.kind, 'enter', 'an unignored job_output breaks the bash run')
})

test('non-tool events between calls do not break the run', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    { seq: 1, type: 'tool/result', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'step/end', data: {} },
    toolCall(3, 1, 2, 'bash', { command: 'echo a' }),
    { seq: 4, type: 'assistant/message', data: {} },
    toolCall(5, 1, 3, 'bash', { command: 'echo a' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })
})

test('calls from an earlier turn never count toward the current turn', async () => {
  const previousTurn = repeated(4, { command: 'echo old' }, 'bash', 1)
  const host = setup()
  const first = await host.preStep(makePayload(makeSession(previousTurn), { turn: 2 }))
  assert.equal(first.decision.kind, 'enter', 'turn 2 has no calls of its own yet')

  const host2 = setup()
  const session = makeSession([
    ...previousTurn,
    toolCall(10, 2, 1, 'bash', { command: 'echo old' }),
    toolCall(11, 2, 2, 'bash', { command: 'echo old' }),
  ])
  const second = await host2.preStep(makePayload(session, { turn: 2 }))
  assert.equal(second.decision.kind, 'enter', 'only two calls belong to turn 2')
})

test('a direct human message resets or suspends the guard', async () => {
  const calls = [
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    toolCall(1, 1, 2, 'bash', { command: 'echo a' }),
    toolCall(2, 1, 3, 'bash', { command: 'echo a' }),
  ]
  const host = setup()
  const withMessage = await host.preStep(makePayload(makeSession(calls), {
    messages: [{ role: 'user', source: { kind: 'user' }, content: [] }],
  }))
  assert.equal(withMessage.decision.kind, 'enter', 'new human input owns this step')

  const host2 = setup()
  const interrupted = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [] } },
    toolCall(2, 1, 2, 'bash', { command: 'echo a' }),
    toolCall(3, 1, 3, 'bash', { command: 'echo a' }),
  ])
  const split = await host2.preStep(makePayload(interrupted))
  assert.equal(split.decision.kind, 'enter', 'the run does not span a direct human message')
})

test('non-human messages between calls do not break the run', async () => {
  const host = setup()
  const session = makeSession([
    toolCall(0, 1, 1, 'bash', { command: 'echo a' }),
    { seq: 1, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [] } },
    toolCall(2, 1, 2, 'bash', { command: 'echo a' }),
    toolCall(3, 1, 3, 'bash', { command: 'echo a' }),
  ])
  const { decision } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })
})

test('maxRepeats is configurable and can be disabled', async () => {
  const host = setup({ maxRepeats: 2 })
  const session = makeSession(repeated(2))
  const { decision } = await host.preStep(makePayload(session))
  assert.deepEqual(decision, { kind: 'reject' })

  const disabledHost = fakeHost()
  apply(disabledHost.ctx, { enabled: false })
  assert.equal(disabledHost.handlers.size, 0, 'disabled guard registers no listeners')
})

test('only the recent tail window is read', async () => {
  const host = setup()
  const session = makeSession(repeated(2), { seq: 1000 })
  await host.preStep(makePayload(session))
  assert.deepEqual(session.calls, [1000 - SCAN_WINDOW])
})

test('an unreadable log fails open and logs a warning', async () => {
  const host = setup()
  const session = makeSession(repeated(3), {
    readEvents: async () => {
      throw new Error('disk gone')
    },
  })
  const { decision, nextCalled } = await host.preStep(makePayload(session))
  assert.equal(decision.kind, 'enter')
  assert.equal(nextCalled, 1)
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /disk gone/)
})

test('a missing session or empty log is a harmless no-op', async () => {
  const host = setup()
  const missing = await host.preStep({ agent: {}, messages: [], turn: 1 })
  assert.equal(missing.decision.kind, 'enter')
  assert.equal(missing.nextCalled, 1)

  const empty = await host.preStep(makePayload(makeSession([])))
  assert.equal(empty.decision.kind, 'enter')
  assert.equal(empty.nextCalled, 1)
  assert.equal(host.logs.warn.length, 0)
})

test('findRepeatStreak is usable on its own with normalized settings', async () => {
  const settings = normalizeConfig({ maxRepeats: 4 })
  const session = makeSession(repeated(4))
  const streak = await findRepeatStreak(makePayload(session), settings)
  assert.equal(streak.tool, 'bash')
  assert.equal(streak.count, 4)
})

test('malformed arguments are compared as raw text', async () => {
  const host = setup()
  const same = makeSession([
    toolCall(0, 1, 1, 'bash', '{broken a'),
    toolCall(1, 1, 2, 'bash', '{broken a'),
    toolCall(2, 1, 3, 'bash', '{broken a'),
  ])
  const blocked = await host.preStep(makePayload(same))
  assert.deepEqual(blocked.decision, { kind: 'reject' })

  const host2 = setup()
  const mixed = makeSession([
    toolCall(0, 1, 1, 'bash', '{broken a'),
    toolCall(1, 1, 2, 'bash', '{broken a'),
    toolCall(2, 1, 3, 'bash', '{broken b'),
  ])
  const entered = await host2.preStep(makePayload(mixed))
  assert.equal(entered.decision.kind, 'enter')
})
