/**
 * Integration tests: a process that a stop ended did not crash.
 *
 * The service here exits 1 when it is ended, as every process does on Windows,
 * where taskkill /F ends it, so a stop and a crash differ only in that the stop
 * was requested. Real Watcher, real processes.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";

/** What a crash of the service emits, in order, with this config. */
const CRASH_EVENTS = ["svc:crashed", "circuit-breaker:triggered"];

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait until the service says its trap is set. A SIGTERM that comes before would
 * end the shell by the signal, with no exit code.
 */
async function trapSet(watcher: Watcher): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const logs = watcher.getLogManager()!.getAll("svc");
    if (logs.some((entry) => entry.data.includes("trap set"))) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the service did not set its trap within 5 s");
}

describe("requested stop integration", () => {
  let tempDir: string;
  let watcher: Watcher | undefined;
  let emitted: string[];

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-stop-"));
    const configPath = path.join(tempDir, "clier-pipeline.json");
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-requested-stop",
        global_env: true,
        safety: {
          max_ops_per_minute: 60,
          debounce_ms: 50,
          circuit_breaker: { enabled: true, error_threshold: 1 },
        },
        pipeline: [
          {
            name: "svc",
            // Exits 1 when SIGTERM ends it, on macOS and Linux too
            command:
              "trap 'exit 1' TERM; echo 'trap set'; while :; do sleep 1; done",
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
    emitted = [];
    for (const name of CRASH_EVENTS) {
      watcher.getEventHandler()!.on(name, (event) => {
        emitted.push(event.name);
      });
    }
  });

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
  });

  it("should neither emit crashed nor count a crash when a stop ends a service", async () => {
    const manager = watcher!.getProcessManager()!;
    await trapSet(watcher!);

    await manager.stopProcess("svc");

    // Both events would come as the exit is handled, before the stop resolves
    expect(manager.getStatus("svc")?.exitCode).toBe(1);
    expect(emitted).toEqual([]);
  });

  it("should report the same exit as a crash when no stop was requested", async () => {
    const manager = watcher!.getProcessManager()!;
    await trapSet(watcher!);
    const pid = manager.getStatus("svc")!.pid!;
    const crashed = new Promise<void>((resolve) => {
      watcher!.getEventHandler()!.on("svc:crashed", () => resolve());
    });

    if (process.platform === "win32") {
      // The whole tree, since Git's bin\bash.exe only launches the bash in
      // usr\bin. taskkill also fails when a `sleep 1` in the tree exits before
      // taskkill ends it, which leaves the shell ended all the same.
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch (err) {
        if (isRunning(pid)) {
          throw err;
        }
      }
    } else {
      process.kill(pid, "SIGTERM");
    }
    await crashed;

    expect(manager.getStatus("svc")?.exitCode).toBe(1);
    expect(emitted).toEqual(CRASH_EVENTS);
  });
});
