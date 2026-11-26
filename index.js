/**
 * dsh-progress-narrator — periodically nudges the model to tell the user, in a
 * sentence or two, what it just did and why, so the user can follow the work.
 *
 * Two gates must both pass, so a checkpoint earns the tokens it costs:
 *   1. weighted tool calls >= `interval`  (work has piled up worth reporting)
 *   2. `minGapSeconds` since the last checkpoint, OR the step just took longer
 *      than `longToolSeconds` (a wait the user felt is the best time to speak)
 *
 * How it works (host-only, no client code, nothing to build):
 * - `tools/post-execute` (waterfall) accumulates a weight per tool execution,
 *   so cheap read-only calls count less than things that change the world;
 * - when both gates pass it appends one synthetic user message
 *   (`source.kind = 'progress-narrator'`) to the decision's `additionalContexts`.
 *   The agent loop logs that message and shows it to the model right after that
 *   step's tool results, i.e. the calmest point to speak;
 * - `agent/pre-step` resets the counter when a genuine user message starts a turn.
 *
 * What that message asks for is prose, deliberately — not a tool call. Measured
 * against the running client (2026-11-26): assistant reply text emitted in the
 * same step as tool calls is what the chat view renders and the human reads,
 * while a tool call of its own is folded into the "已调用工具…" summary line and
 * never appears as a card. 0.3.0 asked for a `progress_narrate` tool call and so
 * made the narration *less* visible than prose, which defeats the whole point.
 *
 * Subagent sessions are skipped outright (`session.header.parentSession` set):
 * nobody reads them, and the old text asked the model to classify itself on every
 * checkpoint, which cost reasoning tokens for nothing.
 */import { randomUUID } from 'node:crypto'

export const name = 'progress-narrator'

/**
 * Zero-dependency plugin: no harness packages are imported, so a linked local
 * checkout activates without needing the profile's node_modules on its
 * resolution path. Defaults + validation live in `normalizeConfig`.
 */
const DEFAULTS = {
  enabled: true,
  interval: 8,          // weighted points per checkpoint
  minGapSeconds: 180,   // never two checkpoints closer than this
  // A step this slow may speak without waiting out the gap. Keep it BELOW
  // minGapSeconds: a step longer than the gap can never bypass anything,
  // because the gap has already elapsed by the time the step ends.
  longToolSeconds: 120,
  weights: {},          // { toolName: number } overrides the heuristics below
  tools: [],
  exclude: [],
}

/** Tools that only look: half a point. */
const READ_HINT = /read|grep|glob|list|search|find|fetch|inspect|status|show|view|tree|markdown|html|diff|stat|image/i
/** Tools that change something: one and a half points. */
const WRITE_HINT = /write|edit|apply|create|delete|move|rename|install|render|run|exec|bash|shell|generate|upload|push|commit|send|post/i
/** Bookkeeping chatter: cheap even though it writes. */
const BOOKKEEPING_HINT = /todo/i

function weightOf(config, toolName) {
  const override = config.weights[toolName]
  if (typeof override === 'number') return override
  if (BOOKKEEPING_HINT.test(toolName)) return 0.5
  if (WRITE_HINT.test(toolName)) return 1.5
  if (READ_HINT.test(toolName)) return 0.5
  return 1
}

/** One checkpoint message, shaped like a logged user message. */
function checkpointMessage(count) {
  const text = `[progress-checkpoint · tool call #${count} this turn]\n`
    + 'Take a breath and tell the user, in 2-3 short sentences and in their language: '
    + 'what just finished (the concrete result, not tool names), why it mattered, and what is next. '
    + 'Write it as reply text in this same step, next to your tool calls — no pause, '
    + 'no waiting for a reply, no headings or lists.'

  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'progress-narrator',
      form: 'notice',
      summary: `进度旁白 · 第 ${count} 次工具调用`,
    },
  }
}

/**
 * Subagent sessions (and anything else parented to another session) have no
 * human reading them, so a checkpoint there is pure token burn. The old text
 * asked the model to work this out for itself on every checkpoint.
 */
function isSubagent(agent) {
  try {
    const header = agent?.session?.header
    return header?.parentSession !== undefined && header?.parentSession !== null
  } catch {
    return false
  }
}

function shouldCount(config, toolName) {
  if (config.exclude.includes(toolName)) return false
  if (config.tools.length === 0) return true
  return config.tools.includes(toolName)
}

function normalizeConfig(raw) {
  const config = { ...DEFAULTS, ...(raw ?? {}) }
  if (!Number.isSafeInteger(config.interval) || config.interval < 2) {
    throw new Error(`progress-narrator: interval must be an integer >= 2, got ${JSON.stringify(config.interval)}`)
  }
  if (!Number.isFinite(config.minGapSeconds) || config.minGapSeconds < 0) {
    throw new Error(`progress-narrator: minGapSeconds must be a number >= 0, got ${JSON.stringify(config.minGapSeconds)}`)
  }
  if (!Number.isFinite(config.longToolSeconds) || config.longToolSeconds < 0) {
    throw new Error(`progress-narrator: longToolSeconds must be a number >= 0, got ${JSON.stringify(config.longToolSeconds)}`)
  }
  for (const key of ['tools', 'exclude']) {
    if (!Array.isArray(config[key]) || config[key].some(v => typeof v !== 'string')) {
      throw new Error(`progress-narrator: ${key} must be an array of tool names`)
    }
  }
  if (typeof config.weights !== 'object' || config.weights === null || Array.isArray(config.weights)) {
    throw new Error('progress-narrator: weights must be an object of { toolName: number }')
  }
  for (const [key, value] of Object.entries(config.weights)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`progress-narrator: weights.${key} must be a number >= 0`)
    }
  }
  return config
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (config.enabled === false) return

  /** agentId -> { calls, weighted, lastFireAt, lastCallAt } for the current turn */
  const states = new Map()

  const stateFor = (agentId) => {
    let state = states.get(agentId)
    if (!state) {
      state = { calls: 0, weighted: 0, lastFireAt: 0, lastCallAt: 0 }
      states.set(agentId, state)
    }
    return state
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (decision.kind !== 'accept') return decision

    const agent = exec.agent
    if (!agent || !shouldCount(config, exec.name)) return decision
    // Nobody reads a subagent's checkpoints; say nothing and spend nothing.
    if (isSubagent(agent)) return decision

    const state = stateFor(agent.id)
    const now = Date.now()
    // Best effort: the harness may not report per-call duration, so fall back to
    // the gap since the previous call, which also covers a slow model step.
    const reported = Number(result?.elapsedMs ?? exec?.elapsedMs ?? 0)
    const gapMs = state.lastCallAt > 0 ? now - state.lastCallAt : 0
    const tookLong = Math.max(reported, gapMs) >= config.longToolSeconds * 1000

    state.calls += 1
    state.weighted += weightOf(config, exec.name)
    state.lastCallAt = now

    if (state.weighted < config.interval) return decision

    const cooledDown = now - state.lastFireAt >= config.minGapSeconds * 1000
    if (!cooledDown && !tookLong) return decision

    state.weighted = 0
    state.lastFireAt = now

    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), checkpointMessage(state.calls)],
    }
  })

  // A genuine user message opens a new turn: restart both the count and the
  // cooldown, so the first checkpoint of a new turn is not blocked by the last.
  ctx.on('agent/pre-step', async (payload, next) => {
    const state = states.get(payload.agent.id)
    if (state && payload.messages.some(message => message.source?.kind === 'user')) {
      state.calls = 0
      state.weighted = 0
      state.lastFireAt = 0
      state.lastCallAt = 0
    }
    return next()
  })
}
