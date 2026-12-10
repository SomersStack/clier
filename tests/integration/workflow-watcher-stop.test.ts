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
            // Once it has printed "up", it takes a second or two to stop on
            // macOS and Linux, where its trap waits for the sleep in progress
            // and then sleeps again. Before that SIGTERM ends it at once: its
            // shell has not set the trap yet. Windows has no SIGTERM, and a
            // stop ends it at once whenever it comes, once finding its
            // processes has taken its moment.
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

  /**
   * The PIDs slow-to-stop starts with, in order, from now on. A copy still
   * running when the test has ended is one that no manager tracks or stops.
   */
  function startsOfSlowToStop(manager: ProcessManager): number[] {
    const pids: number[] = [];
    manager.on("start", (name: string, pid: number) => {
      if (name === "slow-to-stop") pids.push(pid);
    });
    onTestFinished(() => {
      for (const pid of pids.filter(isAlive)) {
        endUntracked(pid);
      }
    });
    return pids;
  }

  /** Settles once the process `name` has printed the line `line` */
  function printed(
    manager: ProcessManager,
    name: string,
    line: string,
  ): Promise<void> {
    return new Promise((resolve) => {
      manager.on("stdout", (from: string, data: string) => {
        if (from === name && data.trim() === line) resolve();
      });
    });
  }

  it("a stop leaves no copy running of a service a restart step was stopping", async () => {
    const manager = watcher.getProcessManager()!;
    const engine = watcher.getWorkflowEngine()!;
    const pids = startsOfSlowToStop(manager);
    // Its trap is set by then on macOS and Linux, so the restart is still
    // stopping it when the watcher's stop reaches it, the case this test is
    // about. What the test asserts holds without that.
    const up = printed(manager, "slow-to-stop", "up");
    await watcher.triggerStage("slow-to-stop");
    await up;
    const run = engine.triggerWorkflow("restart-slow");

    // As clier stop or a reload does, while the step is stopping the service.
    // The stop ends the service too, and the restart then started it again
    // behind the stop: a copy nothing tracked or stopped.
    await watcher.stop();
    await run;

    // The watcher's stop yields to the event loop while its rate limiter
    // stops, before the processes' shutdown begins. If the service has ended
    // by then, as one with a fast stop can, the restart has started it again
    // and the shutdown stops that copy; if not, the shutdown begins first and
    // the restart starts nothing (the next test). Which comes first is a race,
    // so this asserts what holds either way: no copy is left running, and the
    // managers track nothing.
    expect(pids.filter(isAlive)).toEqual([]);
    expect(listed()).toEqual([]);
    expect(
      (engine.getStatus("restart-slow") as WorkflowStatus).active?.status,
    ).toBe("cancelled");
  }, 30000);

  it("a restart step still stopping its service when the processes shut down does not start it again", async () => {
    const manager = watcher.getProcessManager()!;
    const engine = watcher.getWorkflowEngine()!;
    const pids = startsOfSlowToStop(manager);
    await watcher.triggerStage("slow-to-stop");
    const run = engine.triggerWorkflow("restart-slow");

    // As the watcher's stop does, cancel the workflows and shut the processes
    // down, but without the awaits it makes in between. The step sent its
    // stop before triggerWorkflow returned, and the manager learns that the
    // service ended only from the event loop, so the shutdown begins while
    // the restart is still stopping the service: on every OS, however fast
    // the service ends, its trap set or not.
    engine.shutdown();
    await manager.shutdown();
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
