/**
 * Integration tests: a process's output fires only its own on_stdout events.
 *
 * Two services that print the same line when they are ready, as two ASP.NET
 * apps do ("Now listening on: ..."). Real Watcher, real processes.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import type { ClierEvent } from "../../src/types/events.js";
import { tmpdir } from "os";
import path from "path";
import { Watcher } from "../../src/watcher.js";

describe("stdout patterns integration", () => {
  let tempDir: string | undefined;
  let watcher: Watcher | undefined;

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("does not fire a service's ready event when another service prints its line", async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "clier-integ-patterns-"));
    const configPath = path.join(tempDir, "clier-pipeline.json");
    // api prints once this file exists, after the test listens for the events
    const go = path.join(tempDir, "go").split(path.sep).join("/");
    const service = (name: string, command: string) => ({
      name,
      command,
      type: "service",
      events: {
        on_stdout: [{ pattern: "Now listening", emit: `${name}:ready` }],
        on_stderr: false,
        on_crash: true,
      },
    });
    await writeFile(
      configPath,
      JSON.stringify({
        project_name: "integ-stdout-patterns",
        global_env: true,
        safety: { max_ops_per_minute: 60, debounce_ms: 50 },
        pipeline: [
          service(
            "api",
            `while [ ! -f '${go}' ]; do sleep 0.1; done; echo 'Now listening on: https://localhost:7057'; while :; do sleep 1; done`,
          ),
          // Not up yet: prints nothing
          service("web", "while :; do sleep 1; done"),
        ],
      }),
    );

    watcher = new Watcher();
    await watcher.start(configPath, tempDir, {
      detached: false,
      setupSignalHandlers: false,
    });
    const fired: string[] = [];
    for (const name of ["api:ready", "web:ready"]) {
      watcher.getEventHandler()!.on(name, (event: ClierEvent) => {
        fired.push(`${event.name} from ${event.processName}`);
      });
    }
    await writeFile(path.join(tempDir, "go"), "");

    for (let i = 0; i < 400 && fired.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // Both would fire from the same line, so there is nothing more to wait for
    expect(fired).toEqual(["api:ready from api"]);
  }, 30000);
});
