import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const root = { id: 'root' }
const child = { id: 'child' }

function decide({ agent = root, running = 0, rootStatus = 'running', jobs = [], pending = [], toolName = 'wait_agent', services = true, config = {} } = {}) {
  const handlers = new Map()
  const top = { ...root, status: rootStatus }
  const caller = { ...agent, inbox: { nextStep: pending } }
  const available = services
    ? {
        subagents: { rootOf: () => (agent === root ? caller : top), capacityOf: () => ({ running, limit: 8 }) },
        jobs: { list: () => jobs },
      }
    : {}
  apply({ on: (event, handler) => handlers.set(event, handler), get: key => available[key] }, config)
  return handlers.get('tools/pre-execute')({ name: toolName, agent: caller }, async () => ({ kind: 'allow' }))
}

test('wait_agent is denied when no agent or job can wake the caller', async () => {
  const decision = await decide({ jobs: [{ status: 'completed' }] })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /nothing is running/i)
})

test('a subagent alone under an idle root is denied', async () => {
  assert.equal((await decide({ agent: child, running: 1, rootStatus: 'idle' })).kind, 'deny')
})

for (const [label, options] of [
  ['a running subagent', { running: 1 }],
  ['a running job', { jobs: [{ status: 'running' }] }],
  ['a stopping job', { jobs: [{ status: 'stopping' }] }],
  ['pending input', { pending: [{ id: 'm1' }] }],
  ['a sibling of the calling subagent', { agent: child, running: 2, rootStatus: 'idle' }],
  ['the running root of the calling subagent', { agent: child, running: 1 }],
  ['another tool', { toolName: 'bash' }],
  ['missing services', { services: false }],
]) {
  test(`the call proceeds with ${label}`, async () => {
    assert.equal((await decide(options)).kind, 'allow')
  })
}
