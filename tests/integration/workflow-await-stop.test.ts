/**
 * Integration tests: a workflow step that waits for an event a stopped process
 * would have emitted ends, rather than waiting for the workflow's timeout,
 * unless another process that emits it has not been stopped.
 *
 * A stop emits no `<name>:crashed`, so an await on that event, which a stop
 * used to end, now has to be ended this way. Real Watcher, real processes.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";
import type { WorkflowStatus } from "../../src/core/workflow-engine.js";

/** Far longer than any of these tests waits: only a stop can end the steps. */
const WORKFLOW_TIMEOUT_MS = 60000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function awaitWorkflow(name: string, event: string) {
  return {
    name,
    type: "workflow",
    manual: true,
    timeout_ms: WORKFLOW_TIMEOUT_MS,
    steps: [{ action: "await", event }],
  };
}

describe("workflow await on a stopped process", () => {
  let tempDir: string;
  let watcher: Watcher;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-await-"));
    const configPath = path.join(tempDir, "clier-pipeline.json");
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-await-stop",
        global_env: true,
        safety: {
          max_ops_per_minute: 60,
          debounce_ms: 50,
          circuit_breaker: { enabled: false },
        },
        pipeline: [
          {
            name: "svc",
            command: "echo ready; while :; do sleep 1; done",
            type: "service",
            events: {
              on_stdout: [{ pattern: "ready", emit: "svc:ready" }],
              on_stderr: false,
              on_crash: true,
            },
          },
          {
            // Fails at once, then waits a second to restart
            name: "failing",
            command: "echo starting; exit 1",
            type: "service",
            events: {
              on_stdout: [{ pattern: "^listening$", emit: "failing:up" }],
              on_stderr: false,
              on_crash: true,
            },
          },
          {
            // Emits app:ready, as green does, but never prints it
            name: "blue",
            command: "echo booting; while :; do sleep 1; done",
            type: "service",
            events: {
              on_stdout: [{ pattern: "^READY$", emit: "app:ready" }],
              on_stderr: false,
            },
          },
          {
            name: "green",
            command: "echo READY; while :; do sleep 1; done",
            type: "service",
            manual: true,
            events: {
              on_stdout: [{ pattern: "^READY$", emit: "app:ready" }],
              on_stderr: false,
            },
          },
          awaitWorkflow("await-crash", "svc:crashed"),
          awaitWorkflow("await-ready", "svc:ready"),
          awaitWorkflow("await-failing", "failing:up"),
          awaitWorkflow("await-app-ready", "app:ready"),
        ],
      }),
    );

    watcher = new Watcher();
    await watcher.start(configPath, tempDir, {
      detached: false,
      setupSignalHandlers: false,
    });
    await until(() => readyCount() === 1, "svc to start");
  });

  afterEach(async () => {
    await watcher.stop();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  function readyCount(): number {
    return watcher
      .getLogManager()!
      .getAll("svc")
      .filter((entry) => entry.data.includes("ready")).length;
  }

  async function until(condition: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (condition()) return;
      await sleep(25);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /** Whether the run ends within 10 s, a sixth of the workflow's timeout. */
  async function endsSoon(run: Promise<void>): Promise<boolean> {
    return Promise.race([run.then(() => true), sleep(10000).then(() => false)]);
  }

  function lastRun(name: string) {
    return (watcher.getWorkflowEngine()!.getStatus(name) as WorkflowStatus)
      .active;
  }

  it("a stop ends an await on the crash the stop no longer emits", async () => {
    const run = watcher.getWorkflowEngine()!.triggerWorkflow("await-crash");

    await watcher.getProcessManager()!.stopProcess("svc");

    expect(await endsSoon(run)).toBe(true);
    expect(lastRun("await-crash")).toMatchObject({
      status: "failed",
      error: expect.stringContaining(
        '"svc" was stopped before it emitted "svc:crashed"',
      ),
    });
  }, 30000);

  it("a restart does not end the await, and the event still ends it", async () => {
    const run = watcher.getWorkflowEngine()!.triggerWorkflow("await-ready");

    await watcher.getProcessManager()!.restartProcess("svc");

    expect(await endsSoon(run)).toBe(true);
    expect(lastRun("await-ready")?.status).toBe("completed");
    expect(readyCount()).toBe(2);
  }, 30000);

  it("a stop that cancels a pending restart ends the await", async () => {
    const run = watcher.getWorkflowEngine()!.triggerWorkflow("await-failing");
    const manager = watcher.getProcessManager()!;
    await until(
      () => manager.getStatus("failing")?.status === "restarting",
      "the failing service to wait for its restart",
    );

    await manager.stopProcess("failing");

    expect(await endsSoon(run)).toBe(true);
    expect(lastRun("await-failing")).toMatchObject({
      status: "failed",
      error: expect.stringContaining(
        '"failing" was stopped before it emitted "failing:up"',
      ),
    });
  }, 30000);

  it("a stop leaves the await to a process that emits the event and has not started", async () => {
    const run = watcher.getWorkflowEngine()!.triggerWorkflow("await-app-ready");

    await watcher.getProcessManager()!.stopProcess("blue");
    await sleep(500);
    expect(lastRun("await-app-ready")?.status).toBe("running");

    await watcher.triggerStage("green");

    expect(await endsSoon(run)).toBe(true);
    expect(lastRun("await-app-ready")?.status).toBe("completed");
  }, 30000);
});
