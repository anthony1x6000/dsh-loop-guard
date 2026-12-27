# dsh-loop-guard

Stop a DeepSeek Harness agent turn when one tool call keeps repeating with the
same arguments.

A model that gets stuck often reissues the same call — a probe script, a
command with a bumped counter, or an identical read — while collecting more
evidence that never changes. This plugin checks the trailing run of identical
tool calls before every model request; once the run reaches `maxRepeats`, the
step is rejected and the turn ends as `blocked`. No further model request is
sent, so the loop cannot continue.

## Install

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-loop-guard#main"
```

or install it from **Plugins** > **Add plugin** with the package directory or
repository.

## When a turn is blocked

Before each model request (`agent/pre-step`), the guard reads the recent tail
of the session's durable log and counts consecutive `tool/call` events in the
current turn:

- the same tool name and canonically identical arguments count as the same
  call; argument key order is ignored and malformed argument JSON is compared
  as raw text;
- digits attached to a letter or underscore normalize to `#`, so
  `probe-ul12.json` / `probe-ul13.json` and labels `ul12` / `ul13` share one
  fingerprint (disable with `normalizeNumbers: false`);
- standalone numbers such as `"width":1440` keep their value;
- ignored tools (`job_output`, `wait_agent`, `ask_user_question`,
  `todo_write`, `team_task_update`, `update_goal` by default) neither count
  nor break a run;
- a different call, a tool call from an earlier turn, or a direct human
  `user/message` breaks the run.

When the run reaches `maxRepeats`, the guard logs a warning naming the session,
turn, tool and repeat count, returns `reject` for the pre-step, and the agent
loop ends the turn as `blocked`. The guard is stateless — it reads the recent
durable log on each step — so a live install or resume still sees a run already
in progress. If the log cannot be read, the guard fails open and logs a warning.

## Waiting on nothing

`wait_agent` blocks until input arrives, even when every subagent has finished.
The guard denies it when no other agent or background job of the caller is
running and no input is pending, and tells the model to continue or end its turn.

## Configuration

```yaml
- name: 'dsh-loop-guard'
  config:
    maxRepeats: 3            # integer >= 2; consecutive identical calls that block the turn
    ignoreTools: [job_output, wait_agent, ask_user_question, todo_write, team_task_update, update_goal]
    normalizeNumbers: true   # treat identifier-attached digits (ul12/ul13) as the same
    enabled: true            # false registers no listeners, idle-wait guard included
```

Invalid values fail at plugin load with a clear error.

## Limits

- Only consecutive identical calls in one turn are caught. Alternating cycles
  (A, B, A, B), near-identical arguments that differ outside identifier digits
  and standalone numbers, and reasoning-only loops are not detected.
- The guard ends the whole turn as `blocked` (no model request); it does not
  ask the model to reconsider and does not resume the turn automatically.
- It applies to every agent, including subagents.
- Only the last 256 session events are scanned per step; an established run
  still increments and blocks on its next call within that window.
- No tools, no system prompts, no extra model requests, no persistent state.

## Develop

`npm test` uses `node:test` with a fake host context; CI runs it on Node 24.
