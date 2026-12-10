/**
 * Integration tests: stopping the watcher, as `clier stop` and a config reload
 * do, cancels the workflows in flight, and none of them starts a process.
 *
 * The watcher's stop ends the processes, a stop fails a step waiting for the
 * stopped process's event, and that step's on_failure used to run the next
 * step, or the workflow its `<name>:failed` triggers. Either started a process
 * that the stop had already passed, and that nothing then stopped. Real
 * Watcher, real processes.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";
import type { ProcessManager } from "../../src/core/process-manager.js";
import type { WorkflowStatus } from "../../src/core/workflow-engine.js";

/** Far longer than any of these tests waits: only the stop can end the steps. */
const WORKFLOW_TIMEOUT_MS = 60000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("workflows in flight when the watcher stops", () => {
  let tempDir: string;
  let configPath: string;
  let watcher: Watcher;
  /** Each process manager the watcher had: a reload replaces it */
  let managers: ProcessManager[];

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-wf-stop-"));
    configPath = path.join(tempDir, "clier-pipeline.json");
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-wf-watcher-stop",
        global_env: true,
        safety: {
          max_ops_per_minute: 60,
          debounce_ms: 50,
          circuit_breaker: { enabled: false },
        },
        pipeline: [
          {
            name: "svc",
            command: "echo up; while :; do sleep 1; done",
            type: "service",
            events: {
              on_stdout: [{ pattern: "never printed", emit: "svc:ready" }],
              on_stderr: false,
            },
          },
          {
            // Only the workflows start it
            name: "late",
            command: "while :; do sleep 1; done",
            type: "service",
            manual: true,
          },
          {
            name: "wait-then-start",
            type: "workflow",
            manual: true,
            on_failure: "continue",
            timeout_ms: WORKFLOW_TIMEOUT_MS,
            steps: [
              { action: "await", event: "svc:ready" },
              { action: "start", process: "late" },
            ],
          },
          {
            name: "wait",
            type: "workflow",
            manual: true,
            timeout_ms: WORKFLOW_TIMEOUT_MS,
            steps: [{ action: "await", event: "svc:ready" }],
          },
          {
            name: "on-wait-failed",
            type: "workflow",
            trigger_on: ["wait:failed"],
            steps: [{ action: "start", process: "late" }],
          },
        ],
      }),
    );

    watcher = new Watcher();
    managers = [];
    await startWatcher();
  });

  afterEach(async () => {
    await watcher.stop();
    // What a failing test started after a stop, which no watcher stops
    for (const manager of managers) {
      await manager.shutdown(2000);
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  async function startWatcher(): Promise<void> {
    await watcher.start(configPath, tempDir, {
      detached: false,
      setupSignalHandlers: false,
    });
    const manager = watcher.getProcessManager()!;
    managers.push(manager);
    for (let i = 0; i < 400 && !manager.isRunning("svc"); i++) {
      await sleep(25);
    }
    expect(manager.isRunning("svc")).toBe(true);
  }

  /** What the managers list. A stop empties its manager's list. */
  function listed(): string[] {
    return managers.flatMap((manager) =>
      manager.listProcesses().map((p) => p.name),
    );
  }

  it("a stop cancels a workflow waiting for a process's event, and its next step does not run", async () => {
    const engine = watcher.getWorkflowEngine()!;
    const run = engine.triggerWorkflow("wait-then-start");

    await watcher.stop();
    await run;

    expect(listed()).toEqual([]);
    expect(
      (engine.getStatus("wait-then-start") as WorkflowStatus).active,
    ).toMatchObject({
      status: "cancelled",
      steps: [{ status: "failed" }, { status: "skipped" }],
    });
  }, 30000);

  it("a reload cancels it too, and its failure triggers no workflow", async () => {
    const engine = watcher.getWorkflowEngine()!;
    const run = engine.triggerWorkflow("wait");

    // What clier reload does
    await watcher.stop();
    await startWatcher();
    await run;

    expect(listed()).toEqual(["svc"]);
    expect((engine.getStatus("wait") as WorkflowStatus).active?.status).toBe(
      "cancelled",
    );
  }, 30000);
});
