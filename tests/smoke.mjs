// Local smoke test: drive the plugin's listeners with a fake Cordis context.
// Run: node tests/smoke.mjs
import assert from 'node:assert/strict'
import { apply, name } from '../index.js'

assert.equal(name, 'progress-narrator')

function harness(config, options = {}) {
  const listeners = new Map()
  const registered = []
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    get(name) {
      if (name !== 'tools' || options.tools === undefined) return undefined
      return {
        register(tool) {
          registered.push(tool)
          return () => {}
        },
      }
    },
    effect(fn) {
      return fn()
    },
  }
  apply(ctx, config)
  const fire = async (event, ...args) => {
    const fn = listeners.get(event)[0]
    return fn(...args)
  }
  return { fire, registered }
}

const agent = { id: 'agent-a' }
const other = { id: 'agent-b' }

async function step(fire, toolName = 'bash', whichAgent = agent) {
  return fire('tools/post-execute', { name: toolName, agent: whichAgent }, { isError: false }, async () => ({ kind: 'accept' }))
}

const fired = decisions => decisions.filter(d => d.additionalContexts?.length)

// 1) weighted counting: bash = 1.5, so interval 3 fires on the 2nd call
{
  const { fire } = harness({ interval: 3, minGapSeconds: 0 })
  const decisions = []
  for (let i = 0; i < 6; i += 1) decisions.push(await step(fire, 'bash'))
  assert.equal(fired(decisions).length, 3, 'bash (1.5) reaches 3 every two calls')
  assert.equal(decisions[0].additionalContexts, undefined)
  const text = fired(decisions)[0].additionalContexts[0].content[0].text
  assert.match(text, /progress-checkpoint · tool call #2 this turn/)
  assert.equal(fired(decisions)[0].additionalContexts[0].source.kind, 'progress-narrator')
  assert.equal(fired(decisions)[0].additionalContexts[0].source.form, 'notice')
  assert.equal(fired(decisions)[0].additionalContexts[0].role, 'user')
  assert.ok(fired(decisions)[0].additionalContexts[0].id.length > 0, 'message has an id')
}

// 2) read-only tools weigh half, so they take twice as many calls
{
  const { fire } = harness({ interval: 3, minGapSeconds: 0 })
  const decisions = []
  for (let i = 0; i < 6; i += 1) decisions.push(await step(fire, 'read'))
  assert.equal(fired(decisions).length, 1, 'read (0.5) needs six calls for 3 points')
}

// 3) the cooldown gate blocks a second checkpoint
{
  const { fire } = harness({ interval: 2, minGapSeconds: 3600 })
  const decisions = []
  for (let i = 0; i < 8; i += 1) decisions.push(await step(fire, 'bash'))
  assert.equal(fired(decisions).length, 1, 'only the first checkpoint passes the 1h gap')
}

// 4) a long step bypasses the cooldown
{
  const { fire } = harness({ interval: 2, minGapSeconds: 3600, longToolSeconds: 0 })
  const decisions = []
  for (let i = 0; i < 8; i += 1) decisions.push(await step(fire, 'bash'))
  assert.equal(fired(decisions).length, 4, 'every 2 calls spoke because each step counts as long')
}

// 5) a genuine user message resets the counter and the cooldown
{
  const { fire } = harness({ interval: 2, minGapSeconds: 3600 })
  await step(fire)
  assert.equal((await step(fire)).additionalContexts.length, 1, 'first checkpoint fires')
  await fire('agent/pre-step', {
    agent,
    messages: [{ source: { kind: 'user' } }],
    turn: 1,
    step: 0,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((await step(fire)).additionalContexts, undefined, 'count restarted')
  assert.equal((await step(fire)).additionalContexts.length, 1, 'fires again after reset, cooldown included')
}

// 6) synthetic notices do not reset the counter
{
  const { fire } = harness({ interval: 2, minGapSeconds: 0 })
  await step(fire)
  await fire('agent/pre-step', {
    agent,
    messages: [{ source: { kind: 'progress-narrator', form: 'notice' } }],
    turn: 1,
    step: 0,
    signal: new AbortController().signal,
  }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((await step(fire)).additionalContexts.length, 1)
}

// 7) agents are counted independently; excluded tools are ignored
{
  const { fire } = harness({ interval: 2, minGapSeconds: 0, exclude: ['todo_write'] })
  assert.equal((await step(fire, 'bash', agent)).additionalContexts, undefined)
  assert.equal((await step(fire, 'todo_write', agent)).additionalContexts, undefined, 'excluded tool never counts')
  assert.equal((await step(fire, 'bash', other)).additionalContexts, undefined, 'other agent has its own counter')
  assert.equal((await step(fire, 'bash', agent)).additionalContexts.length, 1)
}

// 8) weight overrides win over the heuristics
{
  const { fire } = harness({ interval: 2, minGapSeconds: 0, weights: { bash: 10 } })
  assert.equal((await step(fire, 'bash')).additionalContexts.length, 1, 'one bash call reaches the threshold')
}

// 9) a blocking decision passes through untouched
{
  const { fire } = harness({ interval: 2, minGapSeconds: 0 })
  const blocked = await fire('tools/post-execute', { name: 'bash', agent }, {}, async () => ({ kind: 'block', feedback: [] }))
  assert.equal(blocked.kind, 'block')
  assert.equal(blocked.additionalContexts, undefined)
}

// 10) disabled / invalid config
{
  const { fire } = harness({ enabled: false, interval: 2 })
  await assert.rejects(() => step(fire), /Cannot read properties of undefined/, 'disabled plugin registers no listener')
  assert.throws(() => harness({ interval: 1 }), /interval must be an integer >= 2/)
  assert.throws(() => harness({ interval: 2.5 }), /interval must be an integer >= 2/)
  assert.throws(() => harness({ interval: 2, tools: 'bash' }), /tools must be an array/)
  assert.throws(() => harness({ interval: 2, minGapSeconds: -1 }), /minGapSeconds must be a number >= 0/)
  assert.throws(() => harness({ interval: 2, longToolSeconds: 'slow' }), /longToolSeconds must be a number >= 0/)
  assert.throws(() => harness({ interval: 2, weights: { bash: 'x' } }), /weights\.bash must be a number >= 0/)
  assert.throws(() => harness({ interval: 2, weights: ['bash'] }), /weights must be an object/)
}

// 11) undefined config falls back to defaults (no Config schema is exported)
{
  const { fire } = harness(undefined)
  const decisions = []
  for (let i = 0; i < 6; i += 1) decisions.push(await step(fire, 'bash'))
  assert.equal(fired(decisions).length, 1, 'default interval 8 is reached on the 6th bash call (9 points)')
}

// 12) the checkpoint asks for prose in the same step as the tool calls — the one
// channel the chat view actually renders (a tool call of its own is folded into
// the "已调用工具…" summary line and never reaches the human)
{
  const { fire } = harness({ interval: 2, minGapSeconds: 0 })
  const decisions = []
  for (let i = 0; i < 2; i += 1) decisions.push(await step(fire, 'bash'))
  const text = fired(decisions)[0].additionalContexts[0].content[0].text
  assert.match(text, /tell the user/, 'asks for a sentence to the user')
  assert.match(text, /reply text in this same step/, 'names the visible channel')
  assert.match(text, /next to your tool calls/, 'prose may share the step with tool calls')
  assert.match(text, /in their language/, 'language follows the user')
  assert.match(text, /no pause/, 'no stop-the-world preamble')
  assert.doesNotMatch(text, /progress_narrate/, 'no tool is involved any more')
  assert.doesNotMatch(text, /subagent/i, 'no self-classification clause reaches the model')
}

// 13) the plugin registers no tools at all: a permanent tool would be re-sent
// with every request and would still be invisible in the chat view
{
  const { registered } = harness({}, { tools: {} })
  assert.equal(registered.length, 0, 'nothing is registered with the tools service')
}

// 14) subagent sessions get nothing: no checkpoint, no counter meaning
{
  const parent = { id: 'main-session' }
  const child = { id: 'child-session', session: { header: { parentSession: 'main-session' } } }
  const { fire } = harness({ interval: 2, minGapSeconds: 0 })
  const decisions = []
  for (let i = 0; i < 6; i += 1) decisions.push(await step(fire, 'bash', child))
  assert.equal(fired(decisions).length, 0, 'a subagent is never asked to narrate')
  // ...and it does not poison the parent's counter: 1.5 points per bash call,
  // so the parent still needs its own two calls to reach interval 2
  const after = [await step(fire, 'bash', parent), await step(fire, 'bash', parent)]
  assert.equal(fired(after).length, 1, 'parent still fires on its own count')
}

// 15) config validation, and retired 0.3.0 keys are tolerated rather than fatal
{
  assert.throws(() => harness({ interval: 1 }), /interval must be an integer >= 2/)
  assert.throws(() => harness({ minGapSeconds: -1 }), /minGapSeconds must be a number >= 0/)
  assert.throws(() => harness({ weights: { bash: -1 } }), /weights\.bash must be a number >= 0/)
  const { fire } = harness({ mode: 'tool', toolName: 'progress_narrate', interval: 2, minGapSeconds: 0 })
  const decisions = [await step(fire, 'bash'), await step(fire, 'bash')]
  assert.equal(fired(decisions).length, 1, 'stale 0.3.0 config still runs')
}

console.log('ok: all progress-narrator smoke tests passed')
