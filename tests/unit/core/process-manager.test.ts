import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ProcessManager,
  ProcessConfig,
} from "../../../src/core/process-manager.js";

/**
 * The PIDs of the running node and sleep programs whose command line contains
 * `marker`, read from CIM. Windows has no pgrep, and the Windows process tree is no
 * guide: what is under test is that a stop reaches processes outside the shell's
 * tree.
 */
function windowsProcessesMarked(marker: string): number[] {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `@(Get-CimInstance Win32_Process | Where-Object { @('node.exe', 'sleep.exe') -contains $_.Name -and $_.CommandLine -like '*${marker}*' }) | ForEach-Object { $_.ProcessId }`,
    ],
    { encoding: "utf-8", windowsHide: true },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map(Number);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("ProcessManager", () => {
  let manager: ProcessManager;

  beforeEach(() => {
    manager = new ProcessManager();
  });

  afterEach(async () => {
    await manager.shutdown(1000);
  });

  describe("startProcess", () => {
    it("should start a process with minimal config", async () => {
      const config: ProcessConfig = {
        name: "test-echo",
        command: "echo hello",
        type: "task",
      };

      const startPromise = new Promise<number>((resolve) => {
        manager.on("start", (name, pid) => {
          if (name === "test-echo") {
            resolve(pid);
          }
        });
      });

      await manager.startProcess(config);

      const pid = await startPromise;
      expect(pid).toBeGreaterThan(0);
    });

    it("should emit stdout events", async () => {
      const config: ProcessConfig = {
        name: "test-stdout",
        command: "echo hello",
        type: "task",
      };

      const stdoutPromise = new Promise<string>((resolve) => {
        manager.on("stdout", (name, data) => {
          if (name === "test-stdout") {
            resolve(data);
          }
        });
      });

      await manager.startProcess(config);

      const stdout = await stdoutPromise;
      expect(stdout).toBe("hello");
    });

    it("should emit exit event with complete logs", async () => {
      const config: ProcessConfig = {
        name: "test-exit",
        command: "echo line1 && echo line2",
        type: "task",
      };

      const exitPromise = new Promise<{
        code: number | null;
        stdout: string[];
      }>((resolve) => {
        manager.on("exit", (name, code, signal, logs) => {
          if (name === "test-exit") {
            resolve({ code, stdout: logs.stdout });
          }
        });
      });

      await manager.startProcess(config);

      const { code, stdout } = await exitPromise;
      expect(code).toBe(0);
      expect(stdout).toContain("line1");
      expect(stdout).toContain("line2");
    });

    it("should emit stderr events", async () => {
      const config: ProcessConfig = {
        name: "test-stderr",
        command: "echo error >&2",
        type: "task",
      };

      const stderrPromise = new Promise<string>((resolve) => {
        manager.on("stderr", (name, data) => {
          if (name === "test-stderr") {
            resolve(data);
          }
        });
      });

      await manager.startProcess(config);

      const stderr = await stderrPromise;
      expect(stderr).toBe("error");
    });

    it("should throw error if process already running", async () => {
      const config: ProcessConfig = {
        name: "test-duplicate",
        command: "sleep 10",
        type: "service",
      };

      await manager.startProcess(config);

      await expect(manager.startProcess(config)).rejects.toThrow(
        'Process "test-duplicate" is already running',
      );
    });

    it("should pass environment variables", async () => {
      const config: ProcessConfig = {
        name: "test-env",
        command: "echo $TEST_VAR",
        type: "task",
        env: { TEST_VAR: "my-value" },
      };

      const stdoutPromise = new Promise<string>((resolve) => {
        manager.on("stdout", (name, data) => {
          if (name === "test-env") {
            resolve(data);
          }
        });
      });

      await manager.startProcess(config);

      const stdout = await stdoutPromise;
      expect(stdout).toBe("my-value");
    });
  });

  describe("stopProcess", () => {
    it("should stop a running process", async () => {
      const config: ProcessConfig = {
        name: "test-stop",
        command: "sleep 10",
        type: "service",
      };

      await manager.startProcess(config);
      expect(manager.isRunning("test-stop")).toBe(true);

      await manager.stopProcess("test-stop");

      // Wait a bit for the process to fully stop
      await new Promise((r) => setTimeout(r, 100));

      expect(manager.isRunning("test-stop")).toBe(false);
    });

    it("should throw error if process not found", async () => {
      await expect(manager.stopProcess("non-existent")).rejects.toThrow(
        'Process "non-existent" not found',
      );
    });
  });

  describe("restartProcess", () => {
    it("should restart a process", async () => {
      const config: ProcessConfig = {
        name: "test-restart",
        command: "sleep 10",
        type: "service",
      };

      await manager.startProcess(config);
      const statusBefore = manager.getStatus("test-restart");
      const pidBefore = statusBefore?.pid;

      await manager.restartProcess("test-restart");

      // Wait a bit for the restart
      await new Promise((r) => setTimeout(r, 100));

      const statusAfter = manager.getStatus("test-restart");
      expect(statusAfter?.status).toBe("running");
      // PID should be different after restart
      expect(statusAfter?.pid).not.toBe(pidBefore);
    });

    it("should throw error if process not found", async () => {
      await expect(manager.restartProcess("non-existent")).rejects.toThrow(
        'Process "non-existent" not found',
      );
    });
  });

  describe("deleteProcess", () => {
    it("should delete a process and remove from tracking", async () => {
      const config: ProcessConfig = {
        name: "test-delete",
        command: "sleep 10",
        type: "service",
      };

      await manager.startProcess(config);
      expect(manager.getStatus("test-delete")).toBeDefined();

      await manager.deleteProcess("test-delete");

      expect(manager.getStatus("test-delete")).toBeUndefined();
    });

    it("should handle deleting non-existent process gracefully", async () => {
      await expect(
        manager.deleteProcess("non-existent"),
      ).resolves.toBeUndefined();
    });
  });

  describe("listProcesses", () => {
    it("should list all processes", async () => {
      await manager.startProcess({
        name: "list-1",
        command: "sleep 10",
        type: "service",
      });

      await manager.startProcess({
        name: "list-2",
        command: "sleep 10",
        type: "service",
      });

      const processes = manager.listProcesses();

      expect(processes).toHaveLength(2);
      expect(processes.map((p) => p.name)).toContain("list-1");
      expect(processes.map((p) => p.name)).toContain("list-2");
    });

    it("should return empty array when no processes", () => {
      const processes = manager.listProcesses();
      expect(processes).toEqual([]);
    });
  });

  describe("getStatus", () => {
    it("should return status of a running process", async () => {
      await manager.startProcess({
        name: "status-test",
        command: "sleep 10",
        type: "service",
      });

      const status = manager.getStatus("status-test");

      expect(status).toBeDefined();
      expect(status?.name).toBe("status-test");
      expect(status?.status).toBe("running");
      expect(status?.pid).toBeGreaterThan(0);
    });

    it("should return undefined for non-existent process", () => {
      const status = manager.getStatus("non-existent");
      expect(status).toBeUndefined();
    });
  });

  describe("isRunning", () => {
    it("should return true for running process", async () => {
      await manager.startProcess({
        name: "running-test",
        command: "sleep 10",
        type: "service",
      });

      expect(manager.isRunning("running-test")).toBe(true);
    });

    it("should return false for non-existent process", () => {
      expect(manager.isRunning("non-existent")).toBe(false);
    });
  });

  describe("shutdown", () => {
    it("should stop all running processes", async () => {
      await manager.startProcess({
        name: "shutdown-1",
        command: "sleep 10",
        type: "service",
      });

      await manager.startProcess({
        name: "shutdown-2",
        command: "sleep 10",
        type: "service",
      });

      expect(manager.listProcesses()).toHaveLength(2);

      const result = await manager.shutdown(2000);

      expect(manager.listProcesses()).toHaveLength(0);
      expect(result.stopped).toContain("shutdown-1");
      expect(result.stopped).toContain("shutdown-2");
      expect(result.failed).toHaveLength(0);
    });

    it("should return ShutdownResult with stopped and failed lists", async () => {
      await manager.startProcess({
        name: "shutdown-ok",
        command: "sleep 10",
        type: "service",
      });

      const result = await manager.shutdown(2000);

      expect(result).toHaveProperty("stopped");
      expect(result).toHaveProperty("failed");
      expect(Array.isArray(result.stopped)).toBe(true);
      expect(Array.isArray(result.failed)).toBe(true);
      expect(result.stopped).toContain("shutdown-ok");
    });

    it("should stop processes in reverse order when provided", async () => {
      const stopOrder: string[] = [];
      const originalStopProcess = manager.stopProcess.bind(manager);

      await manager.startProcess({
        name: "first",
        command: "sleep 10",
        type: "service",
      });
      await manager.startProcess({
        name: "second",
        command: "sleep 10",
        type: "service",
      });
      await manager.startProcess({
        name: "third",
        command: "sleep 10",
        type: "service",
      });

      // Track shutdown order by monitoring the exit events
      manager.on("exit", (name) => {
        stopOrder.push(name);
      });

      const result = await manager.shutdown(2000, ["third", "second", "first"]);

      expect(result.stopped).toHaveLength(3);
      // The sequential order should be maintained for reverse-ordered stops
      expect(stopOrder[0]).toBe("third");
      expect(stopOrder[1]).toBe("second");
      expect(stopOrder[2]).toBe("first");
    });

    it("should stop remaining processes in parallel after ordered ones", async () => {
      await manager.startProcess({
        name: "ordered-1",
        command: "sleep 10",
        type: "service",
      });
      await manager.startProcess({
        name: "extra",
        command: "sleep 10",
        type: "service",
      });

      // Only order one process, leave "extra" to be stopped in parallel
      const result = await manager.shutdown(2000, ["ordered-1"]);

      expect(result.stopped).toContain("ordered-1");
      expect(result.stopped).toContain("extra");
      expect(result.failed).toHaveLength(0);
    });

    describe("once it has begun, nothing starts", () => {
      // It stops each process once and then empties the list, so a process that
      // started behind it ran with nothing to track or stop it

      /** The PIDs `name` started with, in order, from now on */
      function startsOf(name: string): number[] {
        const pids: number[] = [];
        manager.on("start", (n, pid) => {
          if (n === name) pids.push(pid);
        });
        return pids;
      }

      it.each<[string, string[] | undefined]>([
        ["first, in the order it was given", ["restarting"]],
        ["with the rest", undefined],
      ])(
        "a restart in progress stops its process and does not start it again (stopped %s)",
        async (_case, order) => {
          const pids = startsOf("restarting");
          await manager.startProcess({
            name: "restarting",
            command: "sleep 10",
            type: "service",
          });

          // A workflow's restart step, or clier service restart, as clier stop or
          // a reload begins: the restart is still stopping the process when the
          // shutdown stops it too
          const restart = manager.restartProcess("restarting").then(
            () => "started again",
            (err: Error) => err.message,
          );
          await manager.shutdown(2000, order);

          expect(await restart).toBe(
            'Process "restarting" not started: the process manager shut down',
          );
          expect(pids).toHaveLength(1);
        },
        10000,
      );

      it("a pending restart does not start its process while another stops", async () => {
        manager.on("error", () => {
          // Max restarts exceeded, when it restarts
        });
        const starts: string[] = [];
        manager.on("start", (name) => starts.push(name));
        // Its stop takes the whole timeout on macOS and Linux once it has
        // printed "up": its shell ignores SIGTERM from then on, so the 20 ms
        // restart comes due during the stop. A SIGTERM before that could end
        // it before the restart came due, and the test would then pass even
        // where a shutdown that has begun does not refuse a start. Windows has
        // no SIGTERM, but ending a tree takes far longer than the 20 ms
        // restart there too.
        const up = new Promise<void>((resolve) => {
          manager.on("stdout", (name, data: string) => {
            if (name === "slow-to-stop" && data.trim() === "up") resolve();
          });
        });
        await manager.startProcess({
          name: "slow-to-stop",
          command: "trap '' TERM; echo up; while :; do sleep 1; done",
          type: "service",
        });
        await up;
        const restartPending = new Promise<void>((resolve) => {
          manager.on("restart", (name) => {
            if (name === "crashing") resolve();
          });
        });
        await manager.startProcess({
          name: "crashing",
          command: "exit 1",
          type: "service",
          restart: { enabled: true, maxRetries: 2, delay: 20 },
        });
        await restartPending;

        await manager.shutdown(1000);

        expect(starts).toEqual(["slow-to-stop", "crashing"]);
      }, 10000);

      it("startProcess throws, while it stops processes and after", async () => {
        await manager.startProcess({
          name: "running",
          command: "sleep 10",
          type: "service",
        });

        // As clier service start, clier service add or a trigger can, then
        const shutdown = manager.shutdown(2000);
        await expect(
          manager.startProcess({
            name: "during",
            command: "sleep 10",
            type: "service",
          }),
        ).rejects.toThrow(
          'Process "during" not started: the process manager shut down',
        );
        await shutdown;
        await expect(
          manager.startProcess({
            name: "after",
            command: "sleep 10",
            type: "service",
          }),
        ).rejects.toThrow(
          'Process "after" not started: the process manager shut down',
        );
        expect(manager.listProcesses()).toEqual([]);
      }, 10000);
    });
  });

  describe("auto-restart for services", () => {
    it("should emit restart event for crashed service", async () => {
      const config: ProcessConfig = {
        name: "test-autorestart",
        command: "exit 1",
        type: "service",
        restart: {
          enabled: true,
          maxRetries: 2,
          delay: 100,
        },
      };

      // Add error listener to prevent unhandled error
      manager.on("error", () => {
        // Expected - max retries will be exceeded
      });

      const restartPromise = new Promise<number>((resolve) => {
        manager.on("restart", (name, attempt) => {
          if (name === "test-autorestart") {
            resolve(attempt);
          }
        });
      });

      await manager.startProcess(config);

      const attempt = await restartPromise;
      expect(attempt).toBe(1);
    }, 10000);

    describe("while a restart is pending", () => {
      const restartDelay = 300;

      /**
       * Start a service that fails at once and waits `restartDelay` to start again.
       * Returns how many times it started so far, read on demand.
       */
      async function startFailingService(
        name: string,
        onRestart?: (name: string) => void,
      ): Promise<{ starts: () => number; restarted: Promise<void> }> {
        let starts = 0;
        manager.on("start", (n) => {
          if (n === name) starts++;
        });
        const restarted = new Promise<void>((resolve) => {
          manager.on("restart", (n) => {
            if (n !== name) return;
            onRestart?.(n);
            resolve();
          });
        });
        await manager.startProcess({
          name,
          command: "exit 1",
          type: "service",
          restart: { enabled: true, maxRetries: 5, delay: restartDelay },
        });
        return { starts: () => starts, restarted };
      }

      const pastTheRestart = () =>
        new Promise((r) => setTimeout(r, restartDelay * 2));

      it("stopProcess cancels it", async () => {
        const svc = await startFailingService("pending-stop");
        await svc.restarted;

        await manager.stopProcess("pending-stop");
        await pastTheRestart();

        expect(svc.starts()).toBe(1);
        expect(manager.getStatus("pending-stop")?.status).toBe("stopped");
      }, 10000);

      it("a stop from a restart listener cancels it", async () => {
        // The listener runs before the restart timer exists
        const svc = await startFailingService("pending-listener", (n) => {
          void manager.stopProcess(n);
        });
        await svc.restarted;
        await pastTheRestart();

        expect(svc.starts()).toBe(1);
      }, 10000);

      it("stopAllInstances cancels it", async () => {
        const svc = await startFailingService("pending-all");
        await svc.restarted;

        await manager.stopAllInstances("pending-all");
        await pastTheRestart();

        expect(svc.starts()).toBe(1);
      }, 10000);

      it("deleteProcess cancels it", async () => {
        // Otherwise the service starts again after it was removed, no longer tracked
        const svc = await startFailingService("pending-delete");
        await svc.restarted;

        await manager.deleteProcess("pending-delete");
        await pastTheRestart();

        expect(svc.starts()).toBe(1);
      }, 10000);

      it("shutdown cancels it", async () => {
        // Otherwise the service starts again after the shutdown, no longer tracked
        const svc = await startFailingService("pending-shutdown");
        await svc.restarted;

        await manager.shutdown(1000);
        await pastTheRestart();

        expect(svc.starts()).toBe(1);
      }, 10000);

      it("startProcess cancels it, and only the new copy runs", async () => {
        // As clier service start, a workflow's start or restart step and a
        // pipeline trigger do. Otherwise the old copy starts again beside the
        // new one, no longer tracked.
        const svc = await startFailingService("pending-start");
        await svc.restarted;

        await manager.startProcess({
          name: "pending-start",
          command: "sleep 10",
          type: "service",
        });
        await pastTheRestart();

        expect(svc.starts()).toBe(2);
        expect(manager.getStatus("pending-start")?.status).toBe("running");
      }, 10000);
    });

    it("should not auto-restart tasks", async () => {
      const config: ProcessConfig = {
        name: "test-task-no-restart",
        command: "exit 1",
        type: "task",
      };

      let restartCalled = false;
      manager.on("restart", (name) => {
        if (name === "test-task-no-restart") {
          restartCalled = true;
        }
      });

      const exitPromise = new Promise<void>((resolve) => {
        manager.on("exit", (name) => {
          if (name === "test-task-no-restart") {
            resolve();
          }
        });
      });

      await manager.startProcess(config);
      await exitPromise;

      // Wait a bit to ensure no restart is triggered
      await new Promise((r) => setTimeout(r, 200));

      expect(restartCalled).toBe(false);
    });
  });

  describe("instance methods", () => {
    it("getInstancesOf should return all instances of a base name", async () => {
      await manager.startProcess({
        name: "worker#1",
        command: "sleep 10",
        type: "task",
      });
      await manager.startProcess({
        name: "worker#2",
        command: "sleep 10",
        type: "task",
      });
      await manager.startProcess({
        name: "other",
        command: "sleep 10",
        type: "task",
      });

      const instances = manager.getInstancesOf("worker");
      expect(instances).toHaveLength(2);
      expect(instances.map((s) => s.name)).toContain("worker#1");
      expect(instances.map((s) => s.name)).toContain("worker#2");
    });

    it("isAnyInstanceRunning should return true when an instance is running", async () => {
      await manager.startProcess({
        name: "worker#1",
        command: "sleep 10",
        type: "task",
      });

      expect(manager.isAnyInstanceRunning("worker")).toBe(true);
      expect(manager.isAnyInstanceRunning("nonexistent")).toBe(false);
    });

    it("stopAllInstances should stop all running instances", async () => {
      await manager.startProcess({
        name: "worker#1",
        command: "sleep 10",
        type: "task",
      });
      await manager.startProcess({
        name: "worker#2",
        command: "sleep 10",
        type: "task",
      });

      expect(manager.isAnyInstanceRunning("worker")).toBe(true);

      await manager.stopAllInstances("worker");

      // Wait for processes to fully stop
      await new Promise((r) => setTimeout(r, 100));

      expect(manager.isAnyInstanceRunning("worker")).toBe(false);
    });

    it("runningInstanceCount should return correct count", async () => {
      expect(manager.runningInstanceCount("worker")).toBe(0);

      await manager.startProcess({
        name: "worker#1",
        command: "sleep 10",
        type: "task",
      });
      expect(manager.runningInstanceCount("worker")).toBe(1);

      await manager.startProcess({
        name: "worker#2",
        command: "sleep 10",
        type: "task",
      });
      expect(manager.runningInstanceCount("worker")).toBe(2);
    });

    it("getInstancesOf should also include base name process", async () => {
      await manager.startProcess({
        name: "worker",
        command: "sleep 10",
        type: "task",
      });
      await manager.startProcess({
        name: "worker#1",
        command: "sleep 10",
        type: "task",
      });

      const instances = manager.getInstancesOf("worker");
      expect(instances).toHaveLength(2);
      expect(instances.map((s) => s.name)).toContain("worker");
      expect(instances.map((s) => s.name)).toContain("worker#1");
    });
  });

  describe("child process cleanup", () => {
    // Not on Windows, which has no pgrep: the Windows tests below cover these
    // sleeps and more.
    it.skipIf(process.platform === "win32")(
      "should kill child processes spawned by shell commands",
      async () => {
        // This test verifies that when we stop a process, any child processes
        // spawned by the shell are also killed (not orphaned)
        const config: ProcessConfig = {
          name: "test-child-cleanup",
          // This command spawns a child sleep process
          command: "sleep 10 & sleep 10",
          type: "service",
        };

        const startPromise = new Promise<number>((resolve) => {
          manager.on("start", (name, pid) => {
            if (name === "test-child-cleanup") {
              resolve(pid);
            }
          });
        });

        await manager.startProcess(config);
        const shellPid = await startPromise;

        // Get PIDs of all sleep processes (children of shell)
        const { execSync } = await import("child_process");
        const childrenBefore = execSync(`pgrep -P ${shellPid}`, {
          encoding: "utf-8",
        })
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((pid) => parseInt(pid));

        expect(childrenBefore.length).toBeGreaterThan(0);

        // Stop the process
        await manager.stopProcess("test-child-cleanup");

        // The shell and every child must be gone. An ended child can take a
        // moment to be reaped, and until then it still answers signal 0.
        let running = [shellPid, ...childrenBefore];
        for (let i = 0; i < 10 && running.length > 0; i++) {
          await new Promise((r) => setTimeout(r, 100));
          running = running.filter(isRunning);
        }
        expect(running, "processes still running after the stop").toEqual([]);
      },
      10000,
    );

    // On Windows a stop must end every process a service started: native programs
    // (node here, as `dotnet run` in practice) with the children they start, and the
    // MSYS programs Git's bash runs (`sleep`, `tail`, `grep`), however the command
    // reaches them. Below the top-level shell, MSYS leaves processes that a script,
    // `#!/usr/bin/env bash` or a pipeline starts outside the shell's Windows
    // process tree (see killTree in src/core/managed-process.ts).
    describe.runIf(process.platform === "win32")("on Windows", () => {
      const node = process.execPath.replace(/\\/g, "/");
      const marker = `${Date.now() % 100000000}`.padStart(8, "1");
      // Each program runs until it is ended and carries the marker in its command
      // line; a sleep's marker is a fraction of a second added to its hour.
      const idle = `setInterval(() => {}, 1000) /* clier-test-${marker} */`;
      const starter = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(idle)}], { stdio: "ignore" }); ${idle}`;
      let dir: string;
      const savedBashEnv = process.env.BASH_ENV;

      const script = (name: string, body: string): string => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, body);
        return file.replace(/\\/g, "/");
      };

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "clier-stop-test-"));
      });

      afterEach(() => {
        if (savedBashEnv === undefined) {
          delete process.env.BASH_ENV;
        } else {
          process.env.BASH_ENV = savedBashEnv;
        }
        for (const pid of windowsProcessesMarked(marker)) {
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
          // a shell left running by a failed test still has a script open
        }
      });

      it.each([
        {
          id: "native",
          shape: "a command that runs native programs, one starting another",
          programs: 3,
          command: () => `"${node}" -e '${idle}' & "${node}" -e '${starter}'`,
        },
        {
          id: "env-bash",
          shape: "a #!/usr/bin/env bash script that runs them",
          programs: 3,
          command: () =>
            `"${script("svc.sh", `#!/usr/bin/env bash\n"${node}" -e '${idle}' &\n"${node}" -e '${starter}'\n`)}"`,
        },
        {
          id: "nested",
          shape: "a script that runs a script that execs one",
          programs: 2,
          command: () => {
            const inner = script(
              "inner.sh",
              `#!/bin/bash\nexec "${node}" -e '${starter}'\n`,
            );
            return `"${script("outer.sh", `#!/bin/bash\n"${inner}"\n`)}"`;
          },
        },
        {
          id: "pipeline",
          shape: "a script whose MSYS pipeline runs in the background",
          programs: 2,
          command: () =>
            `"${script("pipe.sh", `#!/usr/bin/env bash\nsleep 3600 0.${marker} | sleep 3600 0.${marker} &\nwait\n`)}"`,
        },
        {
          // The stop's scan runs without BASH_ENV: under it the scan's own bash
          // would start a job that holds the scan's output open for its timeout.
          id: "bash-env",
          shape:
            "a service whose BASH_ENV file starts a job that keeps its output open",
          programs: 4,
          bashEnv: `sleep 3600 0.${marker} &\n`,
          command: () => `"${node}" -e '${idle}' & "${node}" -e '${starter}'`,
        },
      ])(
        "should stop every process of $shape",
        async ({ id, programs, command, bashEnv }) => {
          if (bashEnv !== undefined) {
            process.env.BASH_ENV = script("bash_env.sh", bashEnv);
          }
          const name = `test-stop-${id}`;
          const startPromise = new Promise<number>((resolve) => {
            manager.on("start", (started, pid) => {
              if (started === name) {
                resolve(pid);
              }
            });
          });
          await manager.startProcess({
            name,
            command: command(),
            type: "service",
          });
          const shellPid = await startPromise;

          let running: number[] = [];
          for (let i = 0; i < 40 && running.length < programs; i++) {
            await new Promise((r) => setTimeout(r, 250));
            running = windowsProcessesMarked(marker);
          }
          expect(running).toHaveLength(programs);

          // A stop that leaves a process holding the output falls back to the
          // force-kill timer, 5 seconds on.
          const stopStarted = Date.now();
          await manager.stopProcess(name);
          expect(Date.now() - stopStarted).toBeLessThan(4000);
          await new Promise((r) => setTimeout(r, 500));

          expect(windowsProcessesMarked(marker)).toEqual([]);
          expect(isRunning(shellPid)).toBe(false);
        },
        30000,
      );
    });
  });

  // On Windows the command reaches Git's bash through the environment, because a
  // command line is parsed again there by Cygwin's rules (see SERVICE_COMMAND_VAR
  // in src/core/managed-process.ts). This pins that it is parsed as /bin/sh parses
  // it on macOS and Linux, where the same expectations hold.
  it("should pass the command to the shell exactly as written", async () => {
    const command = [
      `printf '[%s]\\n' 'a\\\\b' "c\\\\d" 'say "hi"' "it's" '{a,b}' '*' @x`,
      `printf '%s\\n' 's/\\\\/\\//g' | sed 's/\\\\/\\//g'`,
      `cat <<'EOF'`,
      `$HOME \\n "q"`,
      `EOF`,
    ].join("\n");
    const exitPromise = new Promise<{ code: number | null; stdout: string[] }>(
      (resolve) => {
        manager.on("exit", (name, code, signal, logs) => {
          if (name === "test-quoting") {
            resolve({ code, stdout: logs.stdout });
          }
        });
      },
    );

    await manager.startProcess({ name: "test-quoting", command, type: "task" });

    const { code, stdout } = await exitPromise;
    expect(stdout).toEqual([
      "[a\\\\b]",
      "[c\\d]",
      '[say "hi"]',
      "[it's]",
      "[{a,b}]",
      "[*]",
      "[@x]",
      "s///////g",
      '$HOME \\n "q"',
    ]);
    expect(code).toBe(0);
  });
});
