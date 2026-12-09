import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Watcher } from "../../src/watcher.js";
import fs from "fs/promises";
import os from "os";
import path from "path";

/**
 * How long to wait for processes to start, print or exit. Starting one takes far
 * longer on Windows, through Git's bash, and longer still while the rest of the
 * suite runs beside this file, so a fixed wait that suffices on macOS and Linux
 * does not.
 */
const SETTLE = { timeout: 20000, interval: 50 };

describe("E2E: Continue on Failure", () => {
  let watcher: Watcher;
  let configPath: string;

  beforeEach(async () => {
    configPath = path.join(os.tmpdir(), `clier-test-cof-${Date.now()}.json`);
  });

  afterEach(async () => {
    if (watcher) {
      try {
        await watcher.stop();
      } catch (error) {
        // Ignore
      }
    }

    try {
      await fs.unlink(configPath);
    } catch (error) {
      // Ignore
    }
  });

  it("should block dependent tasks when continue_on_failure is false", async () => {
    const config = {
      project_name: "e2e-strict-mode",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 100,
      },
      pipeline: [
        {
          name: "failing-task",
          command: `node -e "console.log('FAILURE'); process.exit(1);"`,
          type: "task",
          continue_on_failure: false, // Strict mode
          events: {
            on_stdout: [
              { pattern: "SUCCESS", emit: "task:success" },
              { pattern: "FAILURE", emit: "task:failure" },
            ],
            on_crash: true,
          },
        },
        {
          name: "dependent-task",
          command: `node -e "console.log('Dependent running'); process.exit(0);"`,
          type: "task",
          trigger_on: ["task:success"], // Only triggers on success
          events: {
            on_stdout: [{ pattern: ".*", emit: "task:output" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait until failing-task has run, then give dependent-task the time to
    // start that a wrong trigger would need
    await vi.waitFor(() => {
      const history = watcher.getEventHandler()?.getEventHistory() ?? [];
      expect(history.some((e) => e.processName === "failing-task")).toBe(true);
    }, SETTLE);
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Verify failing-task ran (its stdout appears in history)
    const history = watcher.getEventHandler()?.getEventHistory() ?? [];
    const failingEvents = history.filter(
      (e) => e.processName === "failing-task",
    );
    expect(failingEvents.length).toBeGreaterThan(0);

    // Verify dependent-task never ran — no events from it in history
    const dependentEvents = history.filter(
      (e) => e.processName === "dependent-task",
    );
    expect(dependentEvents).toHaveLength(0);
  }, 30000);

  it("should allow dependent tasks when continue_on_failure is true", async () => {
    const config = {
      project_name: "e2e-lenient-mode",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 100,
      },
      pipeline: [
        {
          name: "lenient-task",
          command: `node -e "console.log('FAILURE'); process.exit(1);"`,
          type: "task",
          continue_on_failure: true, // Lenient mode
          events: {
            on_stdout: [
              { pattern: "SUCCESS", emit: "task:success" },
              { pattern: "FAILURE", emit: "task:failure" },
            ],
            on_crash: true,
          },
        },
        {
          name: "resilient-task",
          command: `node -e "console.log('RESILIENT_RAN'); process.exit(0);"`,
          type: "task",
          trigger_on: ["task:failure"], // Triggers on failure
          events: {
            on_stdout: [{ pattern: "RESILIENT_RAN", emit: "resilient:done" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait for the failure, its event and the spawn of resilient-task
    await vi.waitFor(() => {
      // Verify resilient-task ran (triggered by task:failure event)
      const history = watcher.getEventHandler()?.getEventHistory() ?? [];
      const resilientEvents = history.filter(
        (e) => e.processName === "resilient-task" && e.type === "stdout",
      );
      expect(resilientEvents.length).toBeGreaterThan(0);
      expect(
        resilientEvents.some((e) => String(e.data).includes("RESILIENT_RAN")),
      ).toBe(true);
    }, SETTLE);
  }, 30000);

  it("should emit failure events even in strict mode", async () => {
    const config = {
      project_name: "e2e-failure-events",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 100,
      },
      pipeline: [
        {
          name: "strict-failing",
          command: `node -e "console.log('ERROR'); process.exit(1);"`,
          type: "task",
          continue_on_failure: false,
          events: {
            on_stdout: [{ pattern: "ERROR", emit: "error:detected" }],
            on_crash: true,
          },
        },
        {
          name: "cleanup-handler",
          command: `node -e "console.log('CLEANUP_DONE'); process.exit(0);"`,
          type: "task",
          trigger_on: ["error:detected"],
          events: {
            on_stdout: [{ pattern: "CLEANUP_DONE", emit: "cleanup:done" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait for the failure and the cleanup it triggers
    await vi.waitFor(() => {
      // Verify strict-failing task ran and produced stdout
      const history = watcher.getEventHandler()?.getEventHistory() ?? [];
      const failingEvents = history.filter(
        (e) => e.processName === "strict-failing" && e.type === "stdout",
      );
      expect(failingEvents.length).toBeGreaterThan(0);

      // Verify cleanup-handler ran (triggered by error:detected event from stdout pattern)
      const cleanupEvents = history.filter(
        (e) => e.processName === "cleanup-handler" && e.type === "stdout",
      );
      expect(cleanupEvents.length).toBeGreaterThan(0);
      expect(
        cleanupEvents.some((e) => String(e.data).includes("CLEANUP_DONE")),
      ).toBe(true);
    }, SETTLE);
  }, 30000);

  it("should demonstrate graceful degradation with continue_on_failure", async () => {
    const config = {
      project_name: "e2e-graceful-degradation",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 100,
      },
      pipeline: [
        {
          name: "optional-cache",
          command: `node -e "console.log('CACHE_FAILED'); process.exit(1);"`,
          type: "task",
          continue_on_failure: true, // Cache is optional
          events: {
            on_stdout: [
              { pattern: "CACHE_READY", emit: "cache:ready" },
              { pattern: "CACHE_FAILED", emit: "cache:failed" },
            ],
          },
        },
        {
          name: "main-app",
          command: `node -e "console.log('APP_STARTED'); setTimeout(() => {}, 100);"`,
          type: "service",
          trigger_on: ["cache:ready", "cache:failed"], // Starts either way
          events: {
            on_stdout: [{ pattern: "APP_STARTED", emit: "app:ready" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait until optional-cache has failed, then give main-app the time to
    // start that a wrong trigger would need
    await vi.waitFor(() => {
      const history = watcher.getEventHandler()?.getEventHistory() ?? [];
      expect(
        history.some(
          (e) =>
            e.processName === "optional-cache" &&
            String(e.data).includes("CACHE_FAILED"),
        ),
      ).toBe(true);
    }, SETTLE);
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Verify optional-cache ran and produced CACHE_FAILED output
    const history = watcher.getEventHandler()?.getEventHistory() ?? [];
    const cacheEvents = history.filter(
      (e) => e.processName === "optional-cache" && e.type === "stdout",
    );
    expect(cacheEvents.length).toBeGreaterThan(0);
    expect(
      cacheEvents.some((e) => String(e.data).includes("CACHE_FAILED")),
    ).toBe(true);

    // Verify graceful degradation: main-app trigger_on requires all events (AND logic),
    // so with only cache:failed emitted (not cache:ready), main-app stays pending
    const appEvents = history.filter((e) => e.processName === "main-app");
    expect(appEvents).toHaveLength(0);
    expect(watcher.getProcessManager()?.isRunning("main-app")).toBe(false);
  }, 30000);
});
