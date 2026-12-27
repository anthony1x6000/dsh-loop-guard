/**
 * DeepSeek Harness loop guard: ends a turn when one tool call keeps repeating
 * with the same arguments.
 *
 * At every `agent/pre-step` the guard reads the recent durable session log and
 * counts the trailing run of identical tool calls in the current turn. When the
 * run reaches `maxRepeats`, the step is rejected: the agent loop ends the turn
 * as `blocked` with no further model request. The guard is stateless; the
 * session log is the source of truth, so a live install or resume still sees a
 * run already in progress.
 *
 * @module dsh-loop-guard
 */

export const name = 'loop-guard'
export const inject = []

export const DEFAULT_MAX_REPEATS = 3
export const DEFAULT_IGNORE_TOOLS = Object.freeze([
  'job_output',
  'wait_agent',
  'ask_user_question',
  'todo_write',
  'team_task_update',
  'update_goal',
])
export const SCAN_WINDOW = 256

const MIN_MAX_REPEATS = 2
const MAX_CYCLE_UNIQUE = 2

/**
 * Validate and normalize the plugin row's config. Misconfiguration throws at
 * load rather than silently changing behavior.
 * @param {unknown} config - raw `config` from the loader patch.
 * @returns {{ enabled: boolean, maxRepeats: number, ignoreTools: string[], normalizeNumbers: boolean }}
 */
export function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('loop-guard: config must be an object')
  }
  const enabled = config.enabled ?? true
  if (typeof enabled !== 'boolean') {
    throw new Error('loop-guard: `enabled` must be a boolean')
  }
  const maxRepeats = config.maxRepeats ?? DEFAULT_MAX_REPEATS
  if (!Number.isInteger(maxRepeats) || maxRepeats < MIN_MAX_REPEATS) {
    throw new Error(`loop-guard: invalid maxRepeats ${maxRepeats} — must be an integer >= ${MIN_MAX_REPEATS}`)
  }
  const ignoreTools = config.ignoreTools ?? DEFAULT_IGNORE_TOOLS
  if (!Array.isArray(ignoreTools)
    || ignoreTools.some(tool => typeof tool !== 'string' || tool.length === 0)) {
    throw new Error('loop-guard: `ignoreTools` must be an array of tool names')
  }
  const normalizeNumbers = config.normalizeNumbers ?? true
  if (typeof normalizeNumbers !== 'boolean') {
    throw new Error('loop-guard: `normalizeNumbers` must be a boolean')
  }
  return { enabled, maxRepeats, ignoreTools: [...ignoreTools], normalizeNumbers }
}

/** Deep key-sort so argument objects that differ only in property order match. */
function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonValue(value[key])
    }
    return sorted
  }
  return value
}

/**
 * Canonical string form of raw tool arguments. Valid JSON is parsed and key
 * sorted; malformed argument text falls back to the raw string.
 */
function canonicalArguments(raw) {
  if (typeof raw === 'string') {
    let value
    try {
      value = JSON.parse(raw)
    } catch {
      return raw
    }
    return JSON.stringify(sortJsonValue(value))
  }
  return JSON.stringify(sortJsonValue(raw ?? null))
}

/**
 * Collapse digits attached to a letter or underscore into `#`, so a renumbered
 * probe file (`probe-ul13.json`, label `ul13`) and its successor share one
 * fingerprint. Standalone numeric values (`"width":1440`) keep their value.
 */
function normalizeDigitSuffixes(canonical) {
  return canonical.replace(/(?<=[A-Za-z_])[0-9]+|[0-9]+(?=[A-Za-z_])/g, '#')
}

/**
 * Identity of one tool call: tool name plus canonical arguments, with optional
 * identifier-number normalization.
 * @param {string} toolName
 * @param {unknown} rawArguments - `tool/call` event `arguments` (a raw JSON string).
 * @param {boolean} [normalizeNumbers]
 * @returns {string}
 */
export function fingerprint(toolName, rawArguments, normalizeNumbers = true) {
  const canonical = canonicalArguments(rawArguments)
  const body = normalizeNumbers ? normalizeDigitSuffixes(canonical) : canonical
  return JSON.stringify([toolName, body])
}

/**
 * Count the trailing run of identical, non-ignored tool calls — or a small
 * interleaved two-call cycle — from the current turn in the recent durable
 * session log. Stops at an earlier turn or a direct human message.
 * @param {object} payload - `agent/pre-step` payload (`agent`, `messages`, `turn`).
 * @param {{ maxRepeats: number, ignoreTools: string[], normalizeNumbers: boolean }} settings
 * @returns {Promise<{ tool: string, count: number, fingerprint: string, window?: number } | undefined>}
 */
export async function findRepeatStreak(payload, settings) {
  if (payload === null || typeof payload !== 'object' || typeof payload.turn !== 'number') {
    return undefined
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  if (messages.some(message => message?.source?.kind === 'user')) {
    return undefined
  }
  const session = payload.agent?.session
  if (session === null || session === undefined || typeof session.readEvents !== 'function') {
    return undefined
  }
  const seq = Number.isInteger(session.seq) ? session.seq : 0
  const fromSeq = Math.max(0, seq - SCAN_WINDOW)
  const events = await session.readEvents(fromSeq)
  if (!Array.isArray(events)) {
    return undefined
  }

  const ignored = new Set(settings.ignoreTools)
  const cycleWindow = settings.maxRepeats * 2
  const counts = new Map()
  let seen = 0
  let streakOpen = true
  let lastFingerprint
  let lastTool
  let count = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user') break
      continue
    }
    if (event.type !== 'tool/call') continue
    const data = event.data
    if (data === null || typeof data !== 'object' || typeof data.name !== 'string') continue
    if (data.turn !== payload.turn) break
    if (ignored.has(data.name)) continue

    const nextFingerprint = fingerprint(data.name, data.arguments, settings.normalizeNumbers)
    if (streakOpen) {
      if (count === 0) {
        lastFingerprint = nextFingerprint
        lastTool = data.name
        count = 1
      } else if (nextFingerprint === lastFingerprint) {
        count += 1
      } else {
        streakOpen = false
      }
      if (streakOpen && count >= settings.maxRepeats) {
        return { tool: lastTool, count, fingerprint: lastFingerprint }
      }
    }

    const entry = counts.get(nextFingerprint)
    if (entry === undefined) {
      counts.set(nextFingerprint, { tool: data.name, count: 1 })
    } else {
      entry.count += 1
    }
    seen += 1
    if (seen >= cycleWindow) break
  }

  if (seen === cycleWindow && counts.size <= MAX_CYCLE_UNIQUE) {
    let bestFingerprint
    let best
    for (const [key, entry] of counts) {
      if (best === undefined || entry.count > best.count) {
        bestFingerprint = key
        best = entry
      }
    }
    if (best !== undefined && best.count >= settings.maxRepeats) {
      return { tool: best.tool, count: best.count, fingerprint: bestFingerprint, window: seen }
    }
  }
  return undefined
}

function formatBlockMessage(turn, sessionId, streak) {
  if (streak.window !== undefined) {
    return `loop-guard: blocked turn ${turn} in session "${sessionId}" after `
      + `${streak.count} identical ${streak.tool} calls in the last ${streak.window} calls`
  }
  return `loop-guard: blocked turn ${turn} in session "${sessionId}" after `
    + `${streak.count} consecutive identical ${streak.tool} calls`
}

const IDLE_WAIT_REASON = 'Nothing is running: no other agent or background job can wake you. '
  + 'Do not wait. Continue the work yourself, or end your turn and report.'

/**
 * Whether `wait_agent` can only time out. Unknown state counts as not idle.
 * @param {object} ctx - plugin context providing `subagents` and `jobs`.
 * @param {object} agent - calling agent.
 */
function isIdleWait(ctx, agent) {
  const subagents = ctx.get('subagents')
  const jobs = ctx.get('jobs')
  if (agent === undefined || subagents === undefined || jobs === undefined) return false
  if (agent.inbox.nextStep.length > 0) return false
  if (jobs.list(agent.id).some(job => job.status === 'running' || job.status === 'stopping')) return false
  const root = subagents.rootOf(agent)
  const isRoot = root.id === agent.id
  if (!isRoot && root.status === 'running') return false
  // The capacity pool counts running subagents, including a calling subagent.
  return subagents.capacityOf(agent).running <= (isRoot ? 0 : 1)
}

/**
 * Install the guard's pre-step, mid-turn, and idle-wait listeners.
 * @param {object} ctx - plugin context; listeners are scoped to it.
 * @param {unknown} [config] - validated by {@link normalizeConfig}.
 */
export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  if (!settings.enabled) return

  const ignored = new Set(settings.ignoreTools)
  const warn = (message) => {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      if (exec.name === 'wait_agent' && isIdleWait(ctx, exec.agent)) {
        return { kind: 'deny', reason: IDLE_WAIT_REASON }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`loop-guard: allowed wait_agent after failing to inspect running work: ${detail}`)
    }
    return next()
  })

  // Drivers that run a whole tool loop inside one DSH step (such as
  // dsh-claude-driver) never re-enter `agent/pre-step` mid-turn, so observe
  // recorded `tool/call` events directly and cancel the running agent.
  ctx.on('session/event', async (session, event) => {
    try {
      if (event?.type !== 'tool/call') return
      const data = event.data
      if (typeof data?.turn !== 'number' || typeof data?.name !== 'string') return
      if (ignored.has(data.name)) return
      const sessionId = session?.header?.id ?? session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      const agent = typeof ctx?.get === 'function' ? ctx.get('agents')?.get?.(sessionId) : undefined
      if (agent === undefined || agent.status !== 'running' || typeof agent.cancel !== 'function') return
      const streak = await findRepeatStreak(
        { agent: { id: sessionId, session }, turn: data.turn, messages: [] },
        settings,
      )
      if (streak === undefined || agent.status !== 'running') return
      const message = formatBlockMessage(data.turn, sessionId, streak)
      warn(message)
      queueMicrotask(() => {
        if (agent.status === 'running') {
          agent.cancel({ kind: 'hook', reason: message }, { keepInbox: true })
        }
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`loop-guard: skipped mid-turn check after failing to inspect the session log: ${detail}`)
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const streak = await findRepeatStreak(payload, settings)
      if (streak !== undefined) {
        const sessionId = payload?.agent?.session?.header?.id
          ?? payload?.agent?.session?.id
          ?? payload?.agent?.id
          ?? 'unknown'
        warn(formatBlockMessage(payload.turn, sessionId, streak))
        return { kind: 'reject' }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      warn(`loop-guard: skipped this step after failing to inspect the session log: ${detail}`)
    }
    return next()
  })
}
