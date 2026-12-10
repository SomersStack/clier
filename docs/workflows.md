# Workflows

Workflows are sequential, triggerable chains of operations that can stop, start, restart processes, evaluate conditions, and await events — all as a single coordinated unit.

## Table of Contents

- [Overview](#overview)
- [Configuration](#configuration)
- [Step Actions](#step-actions)
- [Conditions](#conditions)
- [Failure Handling](#failure-handling)
- [Events](#events)
- [CLI Commands](#cli-commands)
- [Examples](#examples)

## Overview

Add `type: "workflow"` entries to your pipeline array alongside services, tasks, and stages. Workflows execute their steps sequentially and can be triggered manually via CLI or automatically by events.

Key properties:
- **Sequential execution**: Steps run one at a time, in order
- **Concurrency control**: A workflow rejects if already running
- **References only**: Steps reference existing pipeline items by name (no inline commands)
- **Event integration**: Workflows emit events and can be triggered by events

## Configuration

```json
{
  "name": "rebuild-web",
  "type": "workflow",
  "manual": true,
  "trigger_on": ["config:changed"],
  "on_failure": "abort",
  "timeout_ms": 300000,
  "steps": [
    {
      "action": "stop",
      "process": "web",
      "if": { "process": "web", "is": "running" }
    },
    {
      "action": "run",
      "process": "build-web",
      "await": "build-web:success",
      "timeout_ms": 60000
    },
    {
      "action": "start",
      "process": "web",
      "await": "web:ready"
    }
  ]
}
```

### Workflow-Level Fields

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | `string` | required | Unique workflow name |
| `type` | `"workflow"` | required | Must be `"workflow"` |
| `manual` | `boolean` | `false` | Only trigger via CLI (not via events) |
| `trigger_on` | `string[]` | `[]` | Events that auto-trigger this workflow |
| `on_failure` | `string` | `"abort"` | Default failure handling for steps |
| `timeout_ms` | `number` | `600000` | Whole-workflow timeout (10 min default) |
| `steps` | `WorkflowStep[]` | required | Array of steps to execute sequentially |

### Common Step Fields

| Field | Type | Description |
|-------|------|-------------|
| `action` | `string` | Step action (see below) |
| `process` | `string` | Target pipeline process name |
| `event` | `string` | Event name (for `await`/`emit` actions) |
| `await` | `string` | Event to wait for after the action |
| `timeout_ms` | `number` | Per-step timeout (overrides workflow-level) |
| `if` | `Condition` | Skip step if condition is false |
| `on_failure` | `string` | Per-step failure handling override |
| `data` | `object` | Data payload (for `emit` action) |

## Step Actions

| Action | Description | Required Fields | Optional Fields |
|--------|-------------|-----------------|-----------------|
| `run` | Execute a pipeline task/service | `process` | `await`, `timeout_ms` |
| `stop` | Stop a running process | `process` | — |
| `start` | Start a pipeline process | `process` | `await`, `timeout_ms` |
| `restart` | Restart a process (stop + start) | `process` | `await`, `timeout_ms` |
| `await` | Wait for an event | `event` | `timeout_ms` |
| `emit` | Emit a custom event | `event` | `data` |

### Default Await Behavior

- **`run` with a task**: Automatically awaits `<process>:success` if no explicit `await` is set
- **`run` with a service**: Does not auto-await (proceeds immediately)
- **`stop`**: Internally awaits process exit (no explicit `await` needed)

### When the Awaited Process Is Stopped

A step that waits for an event fails, without waiting for its timeout, once each process that emits the event has been stopped while the step waited (by `clier service stop`, a workflow's `stop` step, or anything else that stops it) and none of them is running again or waiting to restart. The processes that emit an event are the one whose built-in event it is (`<name>:success`, `<name>:crashed`, `<name>:error`) and each one whose `on_stdout` patterns emit it. One that has not been stopped during the wait keeps the step waiting, even if it has not started yet. A stop emits no `<name>:crashed`, so this is also what ends a wait for a crash when the process is stopped instead.

A restart is not a stop for this purpose: the step goes on waiting for the restarted process. Neither is a stop that came before the step began to wait. Nor are the stops of `clier stop` and `clier reload`, which cancel the workflow first (see [When Clier Stops](#when-clier-stops)). Stops never end a wait for an event that a workflow's `emit` step sends, since that workflow can still send it. `clier emit` can send any event as well, but a step does not keep waiting for that once the processes that emit its event have been stopped. The step's `on_failure` decides what happens next, as for any failed step.

### When Clier Stops

`clier stop`, `clier restart` and `clier reload`, given no service name, cancel every running workflow before they stop any process. A workflow cancelled this way takes no further step, its `on_failure` does not apply, and it emits no event, not even `<name>:cancelled`, so it triggers nothing. A `restart` step that is still stopping its process when clier begins stopping processes does not start it again, and fails with `Process "<name>" not started: the process manager shut down`; one whose process has already stopped by then may start it again for a moment, and clier then stops it with the rest, so nothing is left running. Run the workflow again once the pipeline is back.

## Conditions

Use the `if` field on any step to conditionally skip it.

### Process State Check

```json
{ "process": "web", "is": "running" }
{ "process": "web", "is": "stopped" }
{ "process": "web", "is": "crashed" }
```

### Logical Operators

```json
{ "not": { "process": "web", "is": "running" } }

{ "all": [
  { "process": "web", "is": "running" },
  { "process": "api", "is": "running" }
]}

{ "any": [
  { "process": "web", "is": "stopped" },
  { "process": "web", "is": "crashed" }
]}
```

## Failure Handling

The `on_failure` field controls what happens when a step fails. It can be set at the workflow level (default for all steps) or per-step (overrides workflow default).

| Value | Behavior |
|-------|----------|
| `"abort"` | Stop the workflow immediately, mark as failed (default) |
| `"continue"` | Log the failure and proceed to the next step |
| `"skip_rest"` | Skip all remaining steps and complete the workflow |

## Events

Workflows emit lifecycle events through the normal event system:

| Event | When |
|-------|------|
| `<name>:started` | Workflow begins execution |
| `<name>:completed` | All steps finished successfully |
| `<name>:failed` | Workflow failed (step failure with `abort`). Never emitted for a cancelled workflow |
| `<name>:cancelled` | Workflow was cancelled with `clier workflow cancel` ([Cancel a running workflow](#cancel-a-running-workflow)) |

These events can be used as `trigger_on` for other pipeline items or workflows, enabling workflow chaining.

## CLI Commands

### Trigger a workflow

```bash
clier workflow run <name>
clier flow <name>          # shorthand alias
```

Both commands show live step-by-step progress:

```
Workflow: fresh-restart (3 steps)

  ✓ Step 1/3  stop api            completed  (0.8s)
  ◐ Step 2/3  run build           running...
  ○ Step 3/3  start api           pending
```

On completion, the final display shows total duration:

```
✓ Workflow "fresh-restart" completed successfully (5.1s)
```

### Machine-readable output (`--json`)

Use the `--json` flag for NDJSON output, ideal for extensions, agents, and scripting:

```bash
clier workflow run <name> --json
clier flow <name> --json
```

Each line is a JSON object representing a state change:

```json
{"type":"started","workflow":"fresh-restart","steps":3,"timestamp":1700000000}
{"type":"step","index":0,"action":"stop","target":"api","status":"completed","duration_ms":800}
{"type":"step","index":1,"action":"run","target":"build","status":"running"}
{"type":"step","index":1,"action":"run","target":"build","status":"completed","duration_ms":3200}
{"type":"step","index":2,"action":"start","target":"api","status":"completed","duration_ms":1100}
{"type":"completed","workflow":"fresh-restart","duration_ms":5100}
```

**NDJSON event types:**

| Type | Fields | Description |
|------|--------|-------------|
| `started` | `workflow`, `steps`, `timestamp` | Workflow execution began |
| `step` | `index`, `action`, `target`, `status`, `duration_ms?`, `error?` | Step status changed |
| `completed` | `workflow`, `duration_ms` | Workflow finished successfully |
| `failed` | `workflow`, `duration_ms?`, `error?` | Workflow failed |
| `cancelled` | `workflow` | Workflow was cancelled |
| `error` | `error` | CLI-level error (e.g., daemon not running) |

### Check status

```bash
clier workflow status [name]   # specific or all workflows
clier workflow list            # list all defined workflows
clier status                   # includes workflow section
```

### Cancel a running workflow

```bash
clier workflow cancel <name>
```

The workflow takes no further step. A step waiting for an event stops waiting, and shows as failed with the error `Workflow cancelled`; a step that is stopping or starting a process finishes that first. Whatever that step does, the workflow ends as cancelled: it emits `<name>:cancelled` and nothing else, and no `on_failure` applies, not even the default `abort`. So a cancel never emits `<name>:failed`, and never starts what triggers on it, such as a rollback.

## Examples

### Rebuild and restart a service

```json
{
  "name": "rebuild-web",
  "type": "workflow",
  "manual": true,
  "steps": [
    { "action": "stop", "process": "web", "if": { "process": "web", "is": "running" } },
    { "action": "run", "process": "build-web" },
    { "action": "start", "process": "web", "await": "web:ready" }
  ]
}
```

```bash
clier flow rebuild-web
```

### Auto-triggered deployment pipeline

```json
{
  "name": "deploy",
  "type": "workflow",
  "trigger_on": ["tests:success"],
  "timeout_ms": 300000,
  "steps": [
    { "action": "run", "process": "build", "timeout_ms": 120000 },
    { "action": "run", "process": "deploy-staging" },
    { "action": "emit", "event": "deploy:complete", "data": { "env": "staging" } }
  ]
}
```

### Graceful restart with health check

```json
{
  "name": "rolling-restart",
  "type": "workflow",
  "manual": true,
  "on_failure": "abort",
  "steps": [
    { "action": "restart", "process": "api-1", "await": "api-1:ready", "timeout_ms": 30000 },
    { "action": "restart", "process": "api-2", "await": "api-2:ready", "timeout_ms": 30000 },
    { "action": "emit", "event": "restart:complete" }
  ]
}
```
