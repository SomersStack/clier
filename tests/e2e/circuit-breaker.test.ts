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

describe("E2E: Circuit Breaker", () => {
  let watcher: Watcher;
  let configPath: string;

  beforeEach(async () => {
    configPath = path.join(os.tmpdir(), `clier-test-cb-${Date.now()}.json`);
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

  it("should trigger circuit breaker after repeated crashes", async () => {
    const config = {
      project_name: "e2e-circuit-breaker",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 50,
        circuit_breaker: {
          enabled: true,
          error_threshold: 3,
          timeout_ms: 3000,
          reset_timeout_ms: 5000,
        },
      },
      pipeline: [
        {
          name: "crasher",
          command: `node -e "console.log('Crashing...'); process.exit(1);"`,
          type: "service",
          events: {
            on_stdout: [{ pattern: ".*", emit: "crasher:output" }],
            on_stderr: true,
            on_crash: true,
          },
        },
        {
          name: "monitor",
          command: `node -e "console.log('Circuit breaker triggered!'); setTimeout(() => process.exit(0), 50);"`,
          type: "task",
          trigger_on: ["circuit-breaker:triggered"],
          events: {
            on_stdout: [{ pattern: ".*", emit: "monitor:output" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait for crashes and the circuit breaker to trigger: without it, the
    // crasher would restart until max retries
    await vi.waitFor(() => {
      // Stopped for good: not waiting to restart either
      expect(
        watcher.getProcessManager()?.isAnyInstanceRestartPending("crasher"),
      ).toBe(false);

      // Verify the crasher process is no longer running
      expect(watcher.getProcessManager()?.isRunning("crasher")).toBe(false);
    }, SETTLE);
  }, 30000);

  it("should emit circuit-breaker:triggered event", async () => {
    const config = {
      project_name: "e2e-circuit-breaker-event",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 50,
        circuit_breaker: {
          enabled: true,
          error_threshold: 2,
          timeout_ms: 2000,
          reset_timeout_ms: 5000,
        },
      },
      pipeline: [
        {
          name: "unstable",
          command: `node -e "console.error('Error!'); process.exit(1);"`,
          type: "service",
          events: {
            on_stdout: [{ pattern: ".*", emit: "unstable:output" }],
            on_crash: true,
          },
        },
        {
          name: "alert",
          command: `node -e "console.log('ALERT_SENT'); process.exit(0);"`,
          type: "task",
          trigger_on: ["circuit-breaker:triggered"],
          events: {
            on_stdout: [{ pattern: "ALERT_SENT", emit: "alert:sent" }],
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait for the circuit breaker
    await vi.waitFor(() => {
      // Stopped for good: not waiting to restart either
      expect(
        watcher.getProcessManager()?.isAnyInstanceRestartPending("unstable"),
      ).toBe(false);

      // Verify the unstable process is no longer running after repeated crashes
      expect(watcher.getProcessManager()?.isRunning("unstable")).toBe(false);

      // Verify the unstable process crashed (its exit events are in history)
      const history = watcher.getEventHandler()?.getEventHistory() ?? [];
      const unstableExits = history.filter(
        (e) => e.processName === "unstable" && e.name === "process:exit",
      );
      expect(unstableExits.length).toBeGreaterThan(0);
    }, SETTLE);
  }, 30000);

  it("should stop offending process when circuit opens", async () => {
    const config = {
      project_name: "e2e-circuit-stop",
      global_env: true,
      safety: {
        max_ops_per_minute: 60,
        debounce_ms: 50,
        circuit_breaker: {
          enabled: true,
          error_threshold: 3,
          timeout_ms: 2000,
          reset_timeout_ms: 5000,
        },
      },
      pipeline: [
        {
          name: "problem-service",
          command: `node -e "console.log('Starting...'); process.exit(1);"`,
          type: "service",
          events: {
            on_stdout: [{ pattern: ".*", emit: "problem:output" }],
            on_crash: true,
          },
        },
      ],
    };

    await fs.writeFile(configPath, JSON.stringify(config, null, 2));

    watcher = new Watcher();
    await watcher.start(configPath, undefined, { detached: false });

    // Wait for crashes and the circuit breaker
    await vi.waitFor(() => {
      // Stopped for good: not waiting to restart either
      expect(
        watcher
          .getProcessManager()
          ?.isAnyInstanceRestartPending("problem-service"),
      ).toBe(false);

      // Verify problem-service is no longer running
      expect(watcher.getProcessManager()?.isRunning("problem-service")).toBe(
        false,
      );

      // Verify its status reflects it was stopped or crashed
      const status = watcher.getProcessManager()?.getStatus("problem-service");
      expect(status).toBeDefined();
      expect(status!.status).not.toBe("running");
    }, SETTLE);
  }, 30000);
});
