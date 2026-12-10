/**
 * Integration test: cancelling a workflow, as `clier workflow cancel` does, ends
 * it as cancelled. It emits `<name>:cancelled` and nothing else, and no
 * on_failure applies.
 *
 * The cancel failed the step waiting for an event, and with the default
 * on_failure, "abort", the run then ended as failed too: it emitted
 * `<name>:failed` after `<name>:cancelled`, so a cancel started the workflows
 * that trigger on the failure, a rollback say. Real Watcher, real processes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";
import type { WorkflowStatus } from "../../src/core/workflow-engine.js";

/** Far longer than the test waits: only the cancel can end the step. */
const WORKFLOW_TIMEOUT_MS = 60000;

describe("a cancelled workflow", () => {
  let tempDir: string;
  let watcher: Watcher;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-wf-cancel-"));
    const configPath = path.join(tempDir, "clier-pipeline.json");
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-wf-cancel",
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
            // Only the workflow that triggers on the failure starts it
            name: "rollback",
            command: "while :; do sleep 1; done",
            type: "service",
            manual: true,
          },
          {
            // on_failure is "abort", the default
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
            steps: [{ action: "start", process: "rollback" }],
          },
        ],
      }),
    );

    watcher = new Watcher();
    await watcher.start(configPath, tempDir, {
      detached: false,
      setupSignalHandlers: false,
    });
    await vi.waitFor(
      () => expect(watcher.getProcessManager()!.isRunning("svc")).toBe(true),
      { timeout: 10000 },
    );
  });

  afterEach(async () => {
    await watcher.stop();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("ends as cancelled while a step waits for an event, and starts nothing that triggers on its failure", async () => {
    const engine = watcher.getWorkflowEngine()!;
    const events: string[] = [];
    for (const name of ["wait:cancelled", "wait:failed"]) {
      watcher.getEventHandler()!.on(name, () => events.push(name));
    }
    const run = engine.triggerWorkflow("wait");

    // As clier workflow cancel does
    await engine.cancelWorkflow("wait");
    await run;

    expect(events).toEqual(["wait:cancelled"]);
    expect((engine.getStatus("wait") as WorkflowStatus).active).toMatchObject({
      status: "cancelled",
      steps: [{ status: "failed", error: "Workflow cancelled" }],
    });
    expect(watcher.getProcessManager()!.isRunning("rollback")).toBe(false);
  }, 30000);
});
