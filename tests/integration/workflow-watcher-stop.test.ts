/**
 * Integration tests: stopping the watcher, as `clier stop` and a config reload
 * do, cancels the workflows in flight, and none of them starts a process.
 *
 * The watcher's stop ends the processes, a stop fails a step waiting for the
 * stopped process's event, and that step's on_failure used to run the next
 * step, or the workflow its `<name>:failed` triggers. Either started a process
 * that the stop had already passed, and that nothing then stopped. So did a
 * restart step that was stopping its process when the watcher stopped. Real
 * Watcher, real processes.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  onTestFinished,
} from "vitest";
import { execFileSync } from "child_process";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";
import type { ProcessManager } from "../../src/core/process-manager.js";
import type { WorkflowStatus } from "../../src/core/workflow-engine.js";

/** Far longer than any of these tests waits: only the stop can end the steps. */
const WORKFLOW_TIMEOUT_MS = 60000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** End a process that no manager tracks, and what it started */
function endUntracked(pid: number): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // It ended meanwhile
  }
}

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
            // Takes a second or two to stop on macOS and Linux, where SIGTERM
            // waits for the sleep in progress and then sleeps again. Windows ends
            // it at once, but finding and ending its processes takes a moment.
            // Either way the watcher's stop reaches it while a restart is still
            // stopping it.
            name: "slow-to-stop",
            command:
              "trap 'sleep 1; exit 0' TERM; echo up; while :; do sleep 1; done",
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
          {
            name: "restart-slow",
            type: "workflow",
            manual: true,
            timeout_ms: WORKFLOW_TIMEOUT_MS,
            steps: [{ action: "restart", process: "slow-to-stop" }],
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

  it("a stop leaves no copy running of a service a restart step was stopping", async () => {
    const manager = watcher.getProcessManager()!;
    const pids: number[] = [];
    manager.on("start", (name: string, pid: number) => {
      if (name === "slow-to-stop") pids.push(pid);
    });
    // A copy started after the first is one no manager tracks or stops
    onTestFinished(() => {
      for (const pid of pids.slice(1).filter(isAlive)) {
        endUntracked(pid);
      }
    });
    await watcher.triggerStage("slow-to-stop");
    const engine = watcher.getWorkflowEngine()!;
    const run = engine.triggerWorkflow("restart-slow");

    // As clier stop or a reload does, while the step is stopping the service.
    // The stop ends the service too, and the restart then started it again
    // behind the stop: a copy nothing tracked or stopped.
    await watcher.stop();
    await run;

    expect(pids).toHaveLength(1);
    expect(
      (engine.getStatus("restart-slow") as WorkflowStatus).active,
    ).toMatchObject({
      status: "cancelled",
      steps: [
        {
          status: "failed",
          error:
            'Process "slow-to-stop" not started: the process manager shut down',
        },
      ],
    });
  }, 30000);
});
