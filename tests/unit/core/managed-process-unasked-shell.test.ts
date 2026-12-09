/**
 * A stop on Windows after the service shell could not be asked, when the service
 * started, whether it is MSYS's or Cygwin's (its probe timed out, say). The stop
 * asks again, and still ends the processes outside the shell's Windows process tree,
 * which only the scan for the service's tag reaches (see killTree in
 * src/core/managed-process.ts).
 *
 * The first probe is made to fail by intercepting spawnSync; every other call, the
 * probe at the stop included, runs for real. This file has a module instance of its
 * own, so the first probe is the one its service's start makes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const probes = vi.hoisted(() => ({ asked: 0 }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const spawnSync = ((...args: Parameters<typeof actual.spawnSync>) => {
    const argv = args[1];
    const isProbe =
      Array.isArray(argv) &&
      argv.some((arg) => String(arg).includes("/proc/self/winpid"));
    if (isProbe && ++probes.asked === 1) {
      return {
        pid: 0,
        output: [],
        stdout: null,
        stderr: null,
        status: null,
        signal: "SIGTERM",
        error: Object.assign(new Error("spawnSync bash ETIMEDOUT"), {
          code: "ETIMEDOUT",
        }),
      };
    }
    return actual.spawnSync(...args);
  }) as typeof actual.spawnSync;
  return { ...actual, spawnSync };
});

import {
  ManagedProcess,
  findGitBash,
} from "../../../src/core/managed-process.js";

/** The PIDs of the running sleep programs whose command line contains `marker`. */
function sleepsMarked(marker: string): number[] {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'sleep.exe' -and $_.CommandLine -like '*${marker}*' }) | ForEach-Object { $_.ProcessId }`,
    ],
    { encoding: "utf-8", windowsHide: true },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number);
}

const gitBash =
  process.platform === "win32"
    ? findGitBash(process.env.PATH ?? "")
    : undefined;

describe.runIf(gitBash !== undefined)(
  "ManagedProcess on Windows, when the shell could not be asked at the start",
  () => {
    // A sleep's marker is a fraction of a second added to its hour
    const marker = `${Date.now() % 100000000}`.padStart(8, "1");
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "clier-unasked-test-"));
    });

    afterEach(() => {
      for (const pid of sleepsMarked(marker)) {
        try {
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // already gone
        }
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // a shell left running by a failed test still has the script open
      }
    });

    it("should ask again at the stop, and end the processes outside the shell's tree", async () => {
      // `#!/usr/bin/env bash` runs the script in a bash outside the shell's tree
      const script = path.join(dir, "pipe.sh");
      fs.writeFileSync(
        script,
        `#!/usr/bin/env bash\nsleep 3600 0.${marker} | sleep 3600 0.${marker} &\nwait\n`,
      );
      const service = new ManagedProcess({
        name: "test-unasked-shell",
        command: `"${script.replace(/\\/g, "/")}"`,
        type: "service",
      });

      await service.start();
      expect(probes.asked).toBe(1);

      let running: number[] = [];
      for (let i = 0; i < 40 && running.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 250));
        running = sleepsMarked(marker);
      }
      expect(running).toHaveLength(2);

      await service.stop();
      await new Promise((r) => setTimeout(r, 500));

      expect(sleepsMarked(marker), "left running by the stop").toEqual([]);
      expect(probes.asked).toBe(2);
    }, 30000);
  },
);
