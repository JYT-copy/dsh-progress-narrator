# dsh-progress-narrator

A tiny host-only Cordis plugin for DeepSeek Harness that makes the model surface
its progress while it works: every few tool calls it is asked to say, in a
sentence or two, **what it just did and why**.

![The two gates](docs/how-it-fires.png)

> **中文摘要**：给 DeepSeek Harness 的宿主侧 Cordis 插件，零依赖、无构建。它每隔一段
> 「够忙且够久」的工作，提醒模型用一两句话把刚做完的事、为什么重要、下一步是什么写在
> **当步的回复正文**里。0.1.0 是每 6 次工具调用必播（太吵）；0.2.0 改成「加权 8 分」+
> 「180 秒冷却 / 120 秒长步」双闸门；0.3.0 试过改成工具调用，实测在对话页看不见，
> 0.4.0 退回正文旁白。安装见下文。

Injected text (model-facing, one logged context message per checkpoint):

```
[progress-checkpoint · tool call #8 this turn]
Take a breath and tell the user, in 2-3 short sentences and in their language:
what just finished (the concrete result, not tool names), why it mattered, and
what is next. Write it as reply text in this same step, next to your tool calls
— no pause, no waiting for a reply, no headings or lists.
```

## When it fires

Two gates must both pass, so a checkpoint earns the tokens it costs:

1. **weighted work** — the accumulated tool weight since the last checkpoint
   reaches `interval`. Read-only tools count `0.5`, tools that write or execute
   count `1.5`, bookkeeping (`*todo*`) counts `0.5`, everything else `1`.
2. **quiet period** — at least `minGapSeconds` have passed since the last
   checkpoint, **or** the step itself took longer than `longToolSeconds`
   (a wait the user felt is the best moment to speak).

A burst of six greps therefore cannot trigger a checkpoint on its own, and a
slow build finishing is a checkpoint even inside the gap.

## How it works

- `tools/post-execute` (waterfall) accumulates weight per agent;
- when both gates pass it appends one synthetic user message
  (`source = { kind: 'progress-narrator', form: 'notice', summary }`) to the
  step's `additionalContexts` — the model reads it right after that step's tool
  results, i.e. the calmest point to speak, not mid-action;
- `agent/pre-step` resets the counter and the cooldown when a real user message
  starts a turn (synthetic notices do **not** reset it);
- counters are keyed by `exec.agent.id`, so main agents and subagents never
  steal each other's progress.

Why `additionalContexts` and not a dynamic system-prompt section: the harness
contract requires model-visible content to go through logged channels, and a
system-prompt text that changes mid-turn drops prefix cache from its first
changed token. Appending a logged `user/message` keeps the prefix stable and is
replayable from the session log. The repetition pattern is copied from the
shipped `@deepseek-ai/dsh-repeat-tool-reminder`.

The reminder renders as a Chat "context injection" row, which the Chat surface
omits in every work-details mode — the user simply sees the model's narration.

## Requirements

- A DeepSeek Harness build that exposes the Cordis host plugin API used here:
  `tools/post-execute` (waterfall) and `agent/pre-step`. Developed and measured
  against the desktop profile (`~/.dsh/profiles/<name>/`).
- No dependencies, no build step. Node 18+ (only `node:crypto` is imported).

## Install

Zero dependencies; the package is normally linked into a profile:

```
plugin_manager  action=install_bundle  target=link:/absolute/path/to/dsh-progress-narrator
```

`install_bundle` links `node_modules/dsh-progress-narrator`, merges
`cordis.patch.yml` (one row id `progress-narrator`) and activates it live.

By hand, without the manager:

1. copy this folder to `~/.dsh/profiles/<profile>/node_modules/dsh-progress-narrator`;
2. copy the row from `cordis.patch.yml` into that profile's patch file
   (`- insert:` then `id: progress-narrator`, `name: 'dsh-progress-narrator'`, `config: {...}`);
3. restart the profile, or toggle the plugin row off/on in Settings -> Plugins.

If the source changes, toggle the row off/on or restart the profile to reload it.

## Config

Edit the `config:` block of the row in this package's `cordis.patch.yml`, then
toggle the plugin row to re-apply:

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | turn checkpoints off without uninstalling |
| `interval` | `8` | weighted points per checkpoint (integer >= 2) |
| `minGapSeconds` | `180` | minimum seconds between two checkpoints |
| `longToolSeconds` | `120` | a step this slow may checkpoint without waiting out the gap (keep it below `minGapSeconds`) |
| `weights` | `{}` | `{ toolName: number }` overrides for the weight heuristics |
| `tools` | `[]` | only count these tool names (empty = all) |
| `exclude` | `[]` | never count these tool names |

No `Config` schema is exported on purpose: importing `@deepseek-ai/schemastery`
from a linked checkout is not resolvable from the profile's `node_modules`, and
the plugin validates/normalizes its own config instead.

## Test

```
node tests/smoke.mjs
```

Covers weighted firing, the cooldown gate, the long-step bypass, per-agent
counters, user-message reset, notice non-reset, excluded tools, weight
overrides, `block` pass-through, invalid config, default config fallback, the
injected wording, the absence of any registered tool, and the subagent skip.

## Why prose, and why not a tool

0.3.0 tried to make the update a `progress_narrate` tool call, on the theory that
a tool call is a step of its own and therefore cannot be stranded in the
reasoning. It was measured against the running client and the theory was wrong
in the worst way:

- an assistant **reply text** written in the same step as tool calls is rendered
  in the chat view and is what the human reads;
- a **tool call of its own** gets folded into the collapsed summary line
  (`已调用工具…`) and never appears as a card, so the narration became *less*
  visible than prose — the opposite of the plugin's purpose.

Registering the tool every turn also re-sent its contract with every request
(tool definitions are part of the prompt), so 0.3.0 paid tokens on both ends and
delivered nothing. 0.4.0 removes the tool and asks for prose again, with the one
instruction that matters: write it as reply text in this same step, next to the
tool calls. The "pause before your next tool call" framing is gone too — it asked
the model to stop and hand back, which is what produced half-answers and drafted
sentences dropped in favour of the next call.

Subagent sessions (`session.header.parentSession` set) are skipped outright: no
one reads them, and the old wording asked the model to classify itself on every
checkpoint.

## Changelog

### 0.4.0

- **`progress_narrate` is gone; checkpoints ask for prose again.** Measured on
  the running client: reply text written alongside tool calls is visible in the
  chat view, a tool call of its own is folded into the `已调用工具…` summary and
  is not. 0.3.0 therefore made the narration *less* visible than prose, which
  defeats the plugin. `mode` and `toolName` are removed (a stale config with
  them still loads and is ignored).
- **Reworded checkpoint.** Shorter, and it names the channel: "write it as reply
  text in this same step, next to your tool calls". The "pause before your next
  tool call / do not end the turn / do not ask a question" scaffolding is gone —
  it invited a stop-and-hand-back, which is what produced half-answers and
  drafted-but-dropped sentences.
- Unchanged: the two gates (weighted `interval`, `minGapSeconds` /
  `longToolSeconds`), per-agent counters, and the subagent skip.

### 0.3.0

- **`mode: 'tool'` (new default).** A checkpoint now asks the model to call
  `progress_narrate` with the update instead of writing it as prose, so the
  narration lands as its own tool card and never leaks into the answer body or
  gets stranded in the reasoning. `mode: 'notice'` keeps the 0.2.0 behaviour.
- The tool is registered once at apply time (not per checkpoint) so the request
  prefix stays stable; the description says to call it only on a checkpoint.
- **Subagents are skipped by the plugin.** The "if you are a subagent, ignore
  this" sentence is gone from the injected text — the model no longer has to
  classify itself on every checkpoint.
- New `toolName` config.

### 0.2.0

- **Both gates instead of a fixed count.** A checkpoint now needs the weighted
  counter to reach `interval` *and* either `minGapSeconds` of quiet or a step
  that took `longToolSeconds`. The old behaviour fired on every 6th tool call,
  which is why long turns were interrupted every few seconds.
- **Weights.** Read-only tools count `0.5`, tools that write or execute `1.5`,
  `*todo*` bookkeeping `0.5`, everything else `1`. Override per tool with
  `weights`.
- `interval` default 6 → 8; new `minGapSeconds` (180) and `longToolSeconds` (120).
  `longToolSeconds` must stay below `minGapSeconds`, otherwise a slow step can
  never bypass the gap (the gap has already elapsed when the step ends) and the
  second gate becomes dead code. `0` is not "off": `>= 0` is always true.
- Config validation for the new fields; the long step is measured from the
  reported `elapsedMs` when the host gives one, otherwise from the wall-clock
  gap between calls.

### 0.1.0

- First version: one checkpoint every 6 tool calls, reset by the next real user
  message.

## Project

| path | what |
| --- | --- |
| `index.js` | the whole plugin: config, weights, the two gates, one injected message |
| `cordis.patch.yml` | the single bundle row and its three tunables |
| `locale/` | plugin name / description strings (en, zh) |
| `tests/smoke.mjs` | stdin-free smoke harness, one assertion group per behaviour |
| `docs/` | figures from the 108-second walkthrough |

![Four versions](docs/four-versions.png)

## License

MIT (c) 2026 JYT — see [LICENSE](LICENSE).
