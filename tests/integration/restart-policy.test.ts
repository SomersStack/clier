/**
 * Integration tests: the restart policy a pipeline item names is the one it gets.
 *
 * Real Watcher, real processes. Each service fails as soon as it starts.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";

describe("restart policy integration", () => {
  let tempDir: string;
  let watcher: Watcher | undefined;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-restart-"));
  });

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it('does not restart a failed service whose restart is "never"', async () => {
    const configPath = path.join(tempDir, "clier-pipeline.json");
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-restart-policy",
        global_env: true,
        safety: {
          max_ops_per_minute: 60,
          debounce_ms: 50,
          circuit_breaker: { enabled: false },
        },
        pipeline: [
          {
            name: "never-svc",
            command: "echo up; exit 1",
            type: "service",
            restart: "never",
          },
          {
            // The default, on-failure: shows that this test sees a restart
            name: "default-svc",
            command: "echo up; exit 1",
            type: "service",
          },
        ],
      }),
    );

    watcher = new Watcher();
    await watcher.start(configPath, tempDir, {
      detached: false,
      setupSignalHandlers: false,
    });
    const manager = watcher.getProcessManager()!;

    // A failed service either waits to restart or stays crashed
    const failed = (name: string) => {
      const status = manager.getStatus(name);
      return status?.status === "crashed" || (status?.restarts ?? 0) > 0;
    };
    for (let i = 0; i < 200; i++) {
      if (failed("never-svc") && failed("default-svc")) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(manager.getStatus("default-svc")?.restarts).toBeGreaterThan(0);
    expect(manager.getStatus("never-svc")).toMatchObject({
      status: "crashed",
      restarts: 0,
    });
  }, 30000);
});
