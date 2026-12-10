/**
 * ManagedProcess - Individual process wrapper with guaranteed stdout capture
 *
 * Spawns a process via child_process and ensures ALL stdout/stderr is captured
 * before emitting the exit event. This fixes the race condition where PM2's
 * event bus could deliver exit events before stdout was fully received.
 */

import { spawn, spawnSync, execFile, ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { createContextLogger } from "../utils/logger.js";

const logger = createContextLogger("ManagedProcess");

const isWindows = process.platform === "win32";

/**
 * The shell that runs pipeline commands, as `spawn`'s `shell` option.
 *
 * On macOS and Linux this is `true`, meaning `/bin/sh`. On Windows `true` means
 * cmd.exe, which cannot run `./scripts/start.sh` or the other POSIX shell syntax
 * pipelines are written in, so Windows uses Git for Windows' bash instead:
 * `CLIER_SHELL` if set, else {@link findGitBash}, else cmd.exe as before.
 *
 * @internal Exported for tests.
 */
export function resolveServiceShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = fs.existsSync,
): string | true {
  if (platform !== "win32") {
    return true;
  }
  return env.CLIER_SHELL || findGitBash(env.PATH ?? "", exists) || true;
}

/**
 * Find Git for Windows' bash.exe: the first one on PATH that is not a WSL launcher,
 * else the one Git installs next to git.exe's directory (`Git\cmd\git.exe` and
 * `Git\mingw64\bin\git.exe` both lead to `Git\bin\bash.exe`).
 *
 * System32 and WindowsApps each hold a bash.exe that starts WSL instead, and
 * CreateProcess searches System32 before PATH, so a bare `bash` would find that one;
 * this returns a full path.
 *
 * @internal Exported for tests.
 */
export function findGitBash(
  pathEnv: string,
  exists: (file: string) => boolean = fs.existsSync,
): string | undefined {
  const dirs = pathEnv.split(path.win32.delimiter).filter(Boolean);
  const isWslLauncherDir = (dir: string) =>
    /[\\/](system32|windowsapps)[\\/]?$/i.test(dir);
  for (const dir of dirs) {
    const candidate = path.win32.join(dir, "bash.exe");
    if (!isWslLauncherDir(dir) && exists(candidate)) {
      return candidate;
    }
  }
  for (const dir of dirs) {
    if (!exists(path.win32.join(dir, "git.exe"))) {
      continue;
    }
    for (const relative of ["../bin/bash.exe", "../../bin/bash.exe"]) {
      const candidate = path.win32.resolve(dir, relative);
      if (exists(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

let serviceShellCache: string | true | undefined;

function serviceShell(): string | true {
  if (serviceShellCache === undefined) {
    serviceShellCache = resolveServiceShell();
    if (isWindows) {
      logger.debug("Windows service shell", { shell: serviceShellCache });
    }
  }
  return serviceShellCache;
}

/**
 * The environment for clier's own scripts, the probe and the scan: the daemon's,
 * without what bash would bring into them from it. That is BASH_ENV, the file bash
 * runs before any `-c` script, which can be slow, end the shell, print, or start a
 * job that keeps the script's output open; and the functions exported to bash
 * (`BASH_FUNC_<name>%%`, or `BASH_FUNC_<name>()` from older bash), one of which
 * named `read` or `echo` would replace the builtin the scripts call. clier's scripts
 * need neither, and services still get both. zsh reads its .zshenv all the same
 * (see {@link winpidLines}).
 */
function scriptEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      const upper = name.toUpperCase();
      return upper !== "BASH_ENV" && !upper.startsWith("BASH_FUNC_");
    }),
  );
}

/**
 * The Windows PIDs in a script's `winpid:<n>` lines. Every other line is ignored, so
 * nothing else a shell prints (from zsh's .zshenv, say) is taken for a PID.
 */
function winpidLines(stdout: string): number[] {
  const pids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^winpid:(\d+)$/.exec(line.trim());
    if (match) {
      pids.push(Number(match[1]));
    }
  }
  return pids;
}

/** The exit status with which {@link MSYS_PROBE_SCRIPT} says yes. */
const MSYS_PROBE_YES = 73;

/**
 * Exits with {@link MSYS_PROBE_YES} under an MSYS or Cygwin shell, which keep each
 * process's Windows PID in /proc/<pid>/winpid, and with 0 under any other shell. It
 * uses only shell builtins, so it works whatever PATH says. It answers with its exit
 * status, not on stdout, so it runs without pipes: a job that a startup file starts,
 * and that keeps a pipe open after the shell has exited, cannot hold the answer up.
 */
const MSYS_PROBE_SCRIPT = `read -r w 2>/dev/null < /proc/self/winpid && exit ${MSYS_PROBE_YES}; exit 0`;

/** How a probe ended: its exit status, or the error if it could not run or finish. */
interface ProbeResult {
  status: number | null;
  error?: Error;
}

function runMsysProbe(shell: string): ProbeResult {
  return spawnSync(shell, ["-c", MSYS_PROBE_SCRIPT], {
    env: scriptEnv(),
    stdio: "ignore",
    timeout: 5000,
    windowsHide: true,
  });
}

/**
 * Whether `shell` is a POSIX shell of MSYS or Cygwin, such as Git's bash: one that
 * reads its command line by Cygwin's rules and lists its processes under /proc.
 *
 * The shell is asked, since nothing on disk tells reliably: Scoop, for one, puts
 * Git's bash behind a shim of its own, in a folder with no Git files in it, and the
 * shim passes the command line and environment through to Git's bash. WSL's
 * bash.exe answers no. Only an absolute path with the name of a POSIX shell is
 * asked: a bare name such as `bash` could start a different program for each
 * service's working directory, and cmd.exe or PowerShell would not read the script.
 *
 * Throws when the shell could not be started or did not answer within 5 s, so that
 * the question can be asked again.
 *
 * @internal Exported for tests.
 */
export function isMsysShell(
  shell: string | true,
  run: (shell: string) => ProbeResult = runMsysProbe,
): shell is string {
  if (
    typeof shell !== "string" ||
    !path.win32.isAbsolute(shell) ||
    !/^(?:ba|da|k|z)?sh(?:\.exe)?$/i.test(path.win32.basename(shell))
  ) {
    return false;
  }
  const { status, error } = run(shell);
  if (error) {
    throw error;
  }
  return status === MSYS_PROBE_YES;
}

/**
 * {@link isMsysShell}, with a warning when the shell is not MSYS's or Cygwin's, unless
 * it is cmd.exe, which services get when no bash is found. The warning gives the
 * probe's exit status, which tells why: 0 from a shell that ran the probe and found
 * no /proc/self/winpid, as WSL's bash does, anything else from one that could not
 * run it. Or it says the shell was not asked, for not being named by an absolute
 * path to a POSIX shell.
 *
 * @internal Exported for tests.
 */
export function askIsMsysShell(
  shell: string | true,
  run: (shell: string) => ProbeResult = runMsysProbe,
): boolean {
  const probe: { result?: ProbeResult } = {};
  const msys = isMsysShell(shell, (asked) => (probe.result = run(asked)));
  if (!msys && typeof shell === "string") {
    logger.warn(
      "The service shell is not MSYS's or Cygwin's, as Git's bash is: services get their commands on its command line, and a stop ends only its process tree",
      probe.result
        ? { shell, probeExitStatus: probe.result.status }
        : {
            shell,
            probe:
              "not run: only an absolute path to sh, bash, dash, ksh or zsh is asked",
          },
    );
  }
  return msys;
}

let serviceShellIsMsysCache: boolean | undefined;

/**
 * Whether services run under an MSYS or Cygwin shell, which is only ever on Windows.
 *
 * The shell is asked once per daemon, at the first start, and synchronously, so a
 * start still reaches spawn() without waiting and a stop() can never come between.
 * The shell does not change while the daemon runs. If it could not be asked, the
 * answer is no for now, `meanwhile` says what that means, and the next start or
 * stop asks again.
 */
function serviceShellIsMsys(meanwhile: string): boolean {
  if (serviceShellIsMsysCache !== undefined) {
    return serviceShellIsMsysCache;
  }
  if (!isWindows) {
    serviceShellIsMsysCache = false;
    return false;
  }
  const shell = serviceShell();
  try {
    serviceShellIsMsysCache = askIsMsysShell(shell);
  } catch (err) {
    // Not cached: the next start or stop asks again
    logger.warn(
      `Could not ask the service shell whether it is MSYS's or Cygwin's; ${meanwhile}`,
      { shell, error: err instanceof Error ? err.message : String(err) },
    );
    return false;
  }
  return serviceShellIsMsysCache;
}

/**
 * The environment variable that marks every process a service starts, on Windows.
 *
 * Each start gives it a new value, and every process the service starts inherits
 * it, which is how a stop finds them all (see {@link killTree}).
 */
const SERVICE_TAG_VAR = "CLIER_SERVICE_TAG";

/**
 * The environment variable that carries a service's command to bash, on Windows.
 *
 * Node puts a `-c` command on the Windows command line, quoted by Microsoft's rules,
 * and Git's bash parses that line again by Cygwin's, which differ: inside quotes
 * `\\` becomes `\`, so `printf '%s' 'a\\b'` would print `a\b`. The environment
 * reaches bash unchanged, so the command travels there instead, and bash runs it
 * with `eval`, which parses it as `sh -c` does on macOS and Linux. The variable is
 * unset before the command runs. Bash's error messages name `eval` where they would
 * name `-c`.
 */
const SERVICE_COMMAND_VAR = "CLIER_SERVICE_COMMAND";

/**
 * Prints `winpid:<Windows PID>` for every MSYS process whose environment holds
 * `CLIER_SERVICE_TAG=$1`. MSYS lists its processes under /proc, each with its
 * environment as NUL-separated entries (hence `grep -z`; `-x` matches a whole entry)
 * and its Windows PID in `winpid`. grep is named by its MSYS path, which every MSYS
 * and Cygwin installation has whatever PATH says. It exits 2 when a process ends
 * while it reads, which is no failure; any higher status, such as bash's 127 for a
 * missing program, fails the scan. The file names are read a line at a time, not
 * split out of `$found`, because zsh does not split an unquoted variable.
 */
const TAGGED_PROCESSES_SCRIPT =
  `found=$(/usr/bin/grep -lzsxF -e "${SERVICE_TAG_VAR}=$1" /proc/[0-9]*/environ); ` +
  `s=$?; [ "$s" -le 2 ] || exit "$s"; ` +
  `echo "$found" | while read -r f; do ` +
  `[ -n "$f" ] && read -r w 2>/dev/null < "\${f%environ}winpid" && echo "winpid:$w"; done; exit 0`;

/**
 * The Windows PIDs of the processes that carry a service's tag. This runs under the
 * service's own shell because each MSYS installation lists only its own processes.
 */
function findTaggedProcesses(shell: string, tag: string): Promise<number[]> {
  return new Promise((resolve, reject) => {
    execFile(
      shell,
      ["-c", TAGGED_PROCESSES_SCRIPT, "clier-stop", tag],
      { env: scriptEnv(), windowsHide: true, timeout: 10000, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(error);
        } else {
          resolve(winpidLines(stdout));
        }
      },
    );
  });
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it is running, but this process may not end it
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * End a service and every process it started, on Windows.
 *
 * Windows has no process groups, so `process.kill(-pid)` throws there, and
 * `child.kill()` ends only the shell: the program it started (`dotnet run`, and the
 * app that starts in turn) keeps running and keeps its ports. `taskkill /T` ends a
 * process and its tree, and `/F` is required because Windows cannot ask a console
 * program to stop: it has no SIGTERM.
 *
 * The shell's tree alone misses most of a service. When an MSYS process (bash, `env`,
 * `sleep`) runs `exec`, as bash does to run a script and `env` does to run the bash
 * of `#!/usr/bin/env bash`, MSYS starts a new Windows process and ends the old one,
 * except for the top-level shell, which Node waits on. Below that shell the new
 * process has no running Windows parent, so the tree reaches neither it nor anything
 * it starts, `dotnet run` included. So every process a service starts carries the
 * service's tag in its environment ({@link SERVICE_TAG_VAR}), and a stop also ends
 * each process that MSYS's /proc shows holding that tag, with its tree. /proc lists
 * MSYS processes, and a native program's children are reached through its tree.
 * Only an MSYS or Cygwin shell is asked to list them, and a shell that could not be
 * asked whether it is one when the service started is asked again here.
 *
 * Still missed, among others: a process started with the tag taken out of its
 * environment (`env -i`, `unset`), the child of a native program that has exited,
 * and a process suspended at the Windows level, by a debugger say. Reading a
 * process's environment asks the process, so each suspended MSYS process on the
 * machine, the service's or not, also makes the scan wait about a second.
 */
async function killTree(pid: number, tag: string | undefined): Promise<void> {
  const targets = new Set([pid]);
  const shell = serviceShell();
  if (
    tag !== undefined &&
    typeof shell === "string" &&
    serviceShellIsMsys("ending this service's tree only")
  ) {
    try {
      for (const found of await findTaggedProcesses(shell, tag)) {
        targets.add(found);
      }
    } catch (err) {
      logger.warn(
        "Could not list a service's processes; ending its tree only",
        {
          pid,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  const pids = [...targets];
  const { code, output } = await new Promise<{ code: number; output: string }>(
    (resolve, reject) => {
      execFile(
        "taskkill",
        [...pids.flatMap((target) => ["/PID", String(target)]), "/T", "/F"],
        { windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          const output = `${stderr}${stdout}`.trim();
          if (!error) {
            resolve({ code: 0, output });
          } else if (typeof error.code === "number") {
            resolve({ code: error.code, output });
          } else {
            reject(error);
          }
        },
      );
    },
  );
  if (code === 0) {
    return;
  }
  // taskkill also fails when a process it was asked to end exits first, as a tree
  // member can while taskkill works through the tree: only a process still running
  // afterwards is a failure.
  const deadline = Date.now() + 1000;
  let running = pids.filter(isRunning);
  while (running.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    running = running.filter(isRunning);
  }
  if (running.length > 0) {
    throw new Error(
      `taskkill exited ${code} and left ${running.join(", ")} running: ${output}`,
    );
  }
  logger.debug("taskkill reported processes that had already exited", {
    pid,
    output,
  });
}

/**
 * Configuration for a managed process
 */
export interface ProcessConfig {
  /** Unique process name */
  name: string;
  /** Command to execute (passed to shell) */
  command: string;
  /** Working directory */
  cwd?: string;
  /** Environment variables */
  env?: Record<string, string>;
  /** Process type: service (long-running, auto-restart) or task (one-shot) */
  type: "service" | "task";
  /** Restart policy for services */
  restart?: RestartPolicy;
  /**
   * Whether to spawn process in detached mode (new process group).
   * When true (default), allows killing entire process tree on stop.
   * Set to false in tests to ensure child processes die with the test runner.
   */
  detached?: boolean;
  /**
   * Input configuration for stdin support.
   * When enabled, stdin is piped to the process allowing writes via writeInput().
   */
  input?: {
    enabled: boolean;
  };
}

/**
 * Restart policy configuration
 */
export interface RestartPolicy {
  /** Enable auto-restart (default: true for services, false for tasks) */
  enabled?: boolean;
  /** Maximum restart attempts before giving up (default: 10) */
  maxRetries?: number;
  /** Base delay in ms before restart (default: 1000) */
  delay?: number;
  /** Backoff strategy (default: exponential) */
  backoff?: "linear" | "exponential";
  /** Maximum delay cap in ms (default: 60000) */
  maxDelay?: number;
  /** Restart mode: "always" restarts on any exit, "on-failure" only on non-zero exit */
  mode?: "always" | "on-failure";
}

/**
 * Process status information
 */
export interface ProcessStatus {
  name: string;
  type: "service" | "task";
  pid?: number;
  status: "running" | "stopped" | "crashed" | "restarting";
  uptime: number;
  restarts: number;
  exitCode?: number;
  signal?: string;
  /** Unix timestamp when process last exited */
  completedAt?: number;
  /** Result of last run */
  completionStatus?: "success" | "failed";
}

/**
 * Buffered logs from a process exit
 */
export interface ExitLogs {
  stdout: string[];
  stderr: string[];
}

/**
 * Events emitted by ManagedProcess
 */
export interface ManagedProcessEvents {
  stdout: (data: string, timestamp: number) => void;
  stderr: (data: string, timestamp: number) => void;
  /** `stopRequested`: the process ended because stop() asked it to. */
  exit: (
    code: number | null,
    signal: string | null,
    logs: ExitLogs,
    stopRequested: boolean,
  ) => void;
  /**
   * A stop ended the process, after its exit event, or cancelled the restart it
   * was waiting for. It will not start again unless something starts it.
   */
  stopped: () => void;
  start: (pid: number) => void;
  restart: (attempt: number) => void;
  error: (error: Error) => void;
}

/**
 * ManagedProcess class
 *
 * Wraps a child process with guaranteed stdout/stderr capture before exit.
 */
export class ManagedProcess extends EventEmitter {
  private child?: ChildProcess;
  private config: ProcessConfig;

  // State tracking
  private _status: ProcessStatus["status"] = "stopped";
  private restartCount = 0;
  private lastStartTime?: number;
  private lastExitCode?: number;
  private lastSignal?: string;
  private restartTimer?: NodeJS.Timeout;
  private stopRequested = false;
  /** Set by close(): the process never starts again */
  private closed = false;
  private lastCompletedAt?: number;
  private _completionStatus?: "success" | "failed";

  // Buffering for guaranteed stdout capture
  private pendingStdout: string[] = [];
  private pendingStderr: string[] = [];
  private stdoutClosed = false;
  private stderrClosed = false;
  private exitInfo?: { code: number | null; signal: string | null };
  /** This run's {@link SERVICE_TAG_VAR} value, on Windows. */
  private serviceTag?: string;

  constructor(config: ProcessConfig) {
    super();
    this.config = config;
  }

  /**
   * Get current process status
   */
  get status(): ProcessStatus {
    return {
      name: this.config.name,
      type: this.config.type,
      pid: this.child?.pid,
      status: this._status,
      // Only count uptime while actually running
      uptime:
        this._status === "running" && this.lastStartTime
          ? Date.now() - this.lastStartTime
          : 0,
      restarts: this.restartCount,
      exitCode: this.lastExitCode,
      signal: this.lastSignal,
      completedAt: this.lastCompletedAt,
      completionStatus: this._completionStatus,
    };
  }

  /**
   * Get process name
   */
  get name(): string {
    return this.config.name;
  }

  /**
   * Check if process is running
   */
  get isRunning(): boolean {
    return this._status === "running";
  }

  /**
   * Check if input is enabled for this process
   */
  get inputEnabled(): boolean {
    return this.config.input?.enabled ?? false;
  }

  /**
   * Whether the process exited and waits to be restarted: not running, and starting
   * again unless a stop cancels it.
   */
  get isRestartPending(): boolean {
    return this._status === "restarting" && !this.stopRequested;
  }

  /**
   * Set the completion status (used by success_filter to override exit-code-based status)
   */
  set completionStatus(value: "success" | "failed" | undefined) {
    this._completionStatus = value;
  }

  /**
   * Write data to process stdin
   *
   * @param data - String data to write to stdin
   * @throws Error if input is not enabled or process is not running
   */
  writeInput(data: string): void {
    if (!this.config.input?.enabled) {
      throw new Error(`Input not enabled for process "${this.config.name}"`);
    }
    if (!this.child?.stdin || this._status !== "running") {
      throw new Error(`Process "${this.config.name}" is not running`);
    }

    this.child.stdin.write(data);
    logger.debug("Wrote input to process", {
      name: this.config.name,
      bytes: data.length,
    });
  }

  /**
   * Start the process
   *
   * @throws Error once {@link close} was called
   */
  async start(): Promise<void> {
    if (this.closed) {
      throw new Error(
        `Process "${this.config.name}" not started: the process manager shut down`,
      );
    }
    if (this._status === "running") {
      logger.warn("Process already running", { name: this.config.name });
      return;
    }

    this.stopRequested = false;
    this.resetBuffers();

    logger.info("Starting process", {
      name: this.config.name,
      command: this.config.command,
      type: this.config.type,
    });

    try {
      // Spawn process with shell to handle command parsing
      // Use detached: true (default) to create a new process group, so we can kill
      // the entire process tree (shell + children) when stopping.
      // Set detached: false in tests to ensure child processes die with the test runner.
      const detached = this.config.detached !== false;
      const shell = serviceShell();
      const env: NodeJS.ProcessEnv = { ...process.env, ...this.config.env };
      let command = this.config.command;
      // On Windows everything a service starts carries this run's tag, which is how
      // stop() finds it all (see killTree). That holds even when the shell could not
      // be asked whether it is MSYS's or Cygwin's: the stop asks again. Under Git's
      // bash, or another MSYS or Cygwin shell, the command also reaches the shell
      // through the environment, not the command line (see SERVICE_COMMAND_VAR).
      this.serviceTag = undefined;
      if (isWindows) {
        this.serviceTag = randomUUID();
        env[SERVICE_TAG_VAR] = this.serviceTag;
      }
      if (
        serviceShellIsMsys(
          "starting this service as under any other shell, and asking again when it is stopped",
        )
      ) {
        env[SERVICE_COMMAND_VAR] = command;
        command = `eval "unset ${SERVICE_COMMAND_VAR}; $${SERVICE_COMMAND_VAR}"`;
      }
      this.child = spawn(command, [], {
        cwd: this.config.cwd || process.cwd(),
        env,
        shell,
        stdio: [this.config.input?.enabled ? "pipe" : "ignore", "pipe", "pipe"],
        // Windows has no process groups (stop() ends the tree with taskkill), and
        // there `detached` means DETACHED_PROCESS: the shell would get no console,
        // so every console program it runs would open a window of its own.
        // windowsHide gives the shell a hidden console that its children share.
        // windowsHide is ignored on macOS and Linux.
        detached: isWindows ? false : detached,
        windowsHide: true,
      });

      this.lastStartTime = Date.now();
      this._status = "running";

      this.setupStreamHandlers();
      this.setupExitHandler();

      if (this.child.pid) {
        this.emit("start", this.child.pid);
        logger.debug("Process started", {
          name: this.config.name,
          pid: this.child.pid,
        });
      }
    } catch (error) {
      this._status = "crashed";
      const err = error instanceof Error ? error : new Error(String(error));
      logger.error("Failed to start process", {
        name: this.config.name,
        error: err.message,
      });
      this.emit("error", err);
      throw err;
    }
  }

  /**
   * Prevent automatic restarts for this process.
   * Clears any pending restart timer and marks the process as stop-requested.
   */
  preventRestart(): void {
    this.stopRequested = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  /**
   * Never start again. start() throws from now on, so a restart in progress
   * stops the process and does not start it, and no restart is scheduled; one
   * that is pending is cancelled, though the process still counts as waiting
   * to restart until a stop ends that. ProcessManager.shutdown() closes each
   * process before it stops any. Unlike a stop, this ends nothing and emits no
   * event.
   */
  close(): void {
    this.closed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
  }

  /**
   * Stop the process
   *
   * @param force - If true, immediately use SIGKILL instead of graceful shutdown
   * @param timeout - Milliseconds to wait before force-killing (default: 5000)
   */
  async stop(force = false, timeout = 5000): Promise<void> {
    if (this._status === "restarting") {
      // It exited and waits to start again: the stop cancels that, or the process
      // would come back after it was stopped
      this.preventRestart();
      this._status = "stopped";
      logger.info("Stopped a process that was waiting to restart", {
        name: this.config.name,
      });
      this.emit("stopped");
      return;
    }
    if (this._status !== "running" || !this.child) {
      logger.debug("Process not running, nothing to stop", {
        name: this.config.name,
      });
      return;
    }

    this.stopRequested = true;

    // Clear any pending restart
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    const pid = this.child.pid;
    const signal = force ? "SIGKILL" : "SIGTERM";

    logger.info("Stopping process", {
      name: this.config.name,
      signal,
      pid,
      force,
    });

    return new Promise((resolve) => {
      let resolved = false;
      const safeResolve = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      const forceKillTimer = setTimeout(() => {
        if (this.child && this._status === "running" && this.child.pid) {
          const detached = this.config.detached !== false;
          logger.warn(
            isWindows
              ? "Force killing process tree"
              : detached
                ? "Force killing process group"
                : "Force killing process",
            {
              name: this.config.name,
              pid: this.child.pid,
            },
          );
          // Kill process (or entire process group if detached) with SIGKILL
          try {
            if (isWindows) {
              killTree(this.child.pid, this.serviceTag).catch((err) => {
                logger.error("Failed to force kill process", {
                  name: this.config.name,
                  pid,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            } else if (detached) {
              process.kill(-this.child.pid, "SIGKILL");
            } else {
              this.child.kill("SIGKILL");
            }
          } catch (err) {
            logger.error("Failed to force kill process", {
              name: this.config.name,
              pid: this.child.pid,
              error: err instanceof Error ? err.message : String(err),
            });
          }

          // Force cleanup after SIGKILL - don't wait for streams
          // Schedule a final verification that process is dead
          setTimeout(() => {
            if (pid && this.isProcessAlive(pid)) {
              logger.error("Process still alive after SIGKILL", {
                name: this.config.name,
                pid,
              });
            } else {
              logger.debug("Process confirmed dead after SIGKILL", {
                name: this.config.name,
                pid,
              });
            }

            // Force emit exit event if it hasn't fired yet
            if (this._status === "running") {
              logger.warn(
                "Forcing exit event emission - streams may not have closed",
                {
                  name: this.config.name,
                  pid,
                },
              );
              this.forceExitCleanup();
            }

            safeResolve();
          }, 500); // Give process 500ms to die after SIGKILL
        }
      }, timeout);

      const cleanup = () => {
        clearTimeout(forceKillTimer);
        safeResolve();
      };

      // Listen for exit
      this.once("exit", cleanup);

      // Send signal to process (or process group if detached)
      if (this.child!.pid && isWindows) {
        // No signals or process groups on Windows: end the shell and everything it
        // started (see killTree). This is immediate; there is no graceful phase.
        const child = this.child!;
        killTree(child.pid!, this.serviceTag).catch((err) => {
          logger.warn("Failed to kill process tree, trying single process", {
            name: this.config.name,
            pid: child.pid,
            error: err instanceof Error ? err.message : String(err),
          });
          child.kill(signal);
        });
      } else if (this.child!.pid) {
        const detached = this.config.detached !== false;
        if (detached) {
          // Kill entire process group (negative PID) - ensures all child processes are killed
          try {
            process.kill(-this.child!.pid, signal);
          } catch (err) {
            // Fallback to killing just the main process if group kill fails
            logger.warn("Failed to kill process group, trying single process", {
              name: this.config.name,
              pid: this.child!.pid,
              error: err instanceof Error ? err.message : String(err),
            });
            this.child!.kill(signal);
          }
        } else {
          // Non-detached: just kill the main process, children will die with it
          this.child!.kill(signal);
        }
      } else {
        this.child!.kill(signal);
      }
    });
  }

  /**
   * Restart the process
   *
   * @param force - If true, use SIGKILL for the stop phase
   */
  async restart(force = false): Promise<void> {
    await this.stop(force);
    this.restartCount = 0; // Reset count on manual restart
    await this.start();
  }

  /**
   * Setup stdout/stderr stream handlers
   */
  private setupStreamHandlers(): void {
    if (!this.child) return;

    // Handle stdout
    this.child.stdout?.on("data", (chunk: Buffer) => {
      const lines = chunk
        .toString()
        .split("\n")
        .filter((line) => line.length > 0);

      for (const line of lines) {
        const timestamp = Date.now();
        this.pendingStdout.push(line);
        this.emit("stdout", line, timestamp);
      }
    });

    this.child.stdout?.on("close", () => {
      this.stdoutClosed = true;
      this.maybeEmitExit();
    });

    // Handle stderr
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const lines = chunk
        .toString()
        .split("\n")
        .filter((line) => line.length > 0);

      for (const line of lines) {
        const timestamp = Date.now();
        this.pendingStderr.push(line);
        this.emit("stderr", line, timestamp);
      }
    });

    this.child.stderr?.on("close", () => {
      this.stderrClosed = true;
      this.maybeEmitExit();
    });
  }

  /**
   * Setup process exit handler
   */
  private setupExitHandler(): void {
    if (!this.child) return;

    this.child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal: signal || null };
      this.lastExitCode = code ?? undefined;
      this.lastSignal = signal ?? undefined;
      this.maybeEmitExit();
    });

    this.child.on("error", (error) => {
      logger.error("Process error", {
        name: this.config.name,
        error: error.message,
      });
      this.emit("error", error);
    });
  }

  /**
   * Emit exit event only after ALL streams are closed
   *
   * This is the key fix for the PM2 race condition - we guarantee
   * that all stdout/stderr has been captured before the exit event fires.
   */
  private maybeEmitExit(): void {
    // Wait for all three conditions: exit received + both streams closed
    if (!this.exitInfo || !this.stdoutClosed || !this.stderrClosed) {
      return;
    }

    const { code, signal } = this.exitInfo;

    // Update status - "stopped" if explicitly requested or clean exit, "crashed" otherwise
    if (this.stopRequested || code === 0) {
      this._status = "stopped";
    } else {
      this._status = "crashed";
    }

    // Track completion
    this.lastCompletedAt = Date.now();
    this._completionStatus = code === 0 ? "success" : "failed";

    logger.info("Process exited", {
      name: this.config.name,
      code,
      signal,
      stdoutLines: this.pendingStdout.length,
      stderrLines: this.pendingStderr.length,
    });

    // Emit exit with complete logs
    const logs: ExitLogs = {
      stdout: [...this.pendingStdout],
      stderr: [...this.pendingStderr],
    };

    // Read before the exit event: a listener of it can set the flag (the circuit
    // breaker, through preventRestart) for an exit no stop asked for
    const stopRequested = this.stopRequested;
    this.emit("exit", code, signal, logs, stopRequested);
    if (stopRequested) {
      this.emit("stopped");
    }

    // Clear buffers
    this.resetBuffers();

    // Handle auto-restart for services
    if (this.shouldAutoRestart(code)) {
      this.scheduleRestart();
    }
  }

  /**
   * Check if process should auto-restart
   */
  private shouldAutoRestart(exitCode: number | null): boolean {
    // Never restart if stop was requested
    if (this.stopRequested) {
      return false;
    }

    // Nor once closed: the restart could not start it
    if (this.closed) {
      return false;
    }

    // Tasks don't auto-restart
    if (this.config.type === "task") {
      return false;
    }

    // Check restart policy
    const policy = this.config.restart;
    if (policy?.enabled === false) {
      return false;
    }

    // Check restart mode — "on-failure" skips restart on exit 0
    const mode = policy?.mode ?? "on-failure";
    if (mode === "on-failure" && exitCode === 0) {
      return false;
    }

    // Check max retries
    const maxRetries = policy?.maxRetries ?? 10;
    if (this.restartCount >= maxRetries) {
      logger.error("Max restarts exceeded", {
        name: this.config.name,
        restarts: this.restartCount,
        maxRetries,
      });
      this.emit(
        "error",
        new Error(
          `Max restarts (${maxRetries}) exceeded for ${this.config.name}`,
        ),
      );
      return false;
    }

    return true;
  }

  /**
   * Schedule a restart with backoff
   */
  private scheduleRestart(): void {
    const delay = this.calculateRestartDelay();
    this._status = "restarting";
    this.restartCount++;

    logger.info("Scheduling restart", {
      name: this.config.name,
      attempt: this.restartCount,
      delayMs: delay,
    });

    this.emit("restart", this.restartCount);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      // A stop while it waited cancels the restart, even one that came before
      // this timer was set, from a listener of the restart event. So does a
      // close, after which start() throws.
      if (this.stopRequested || this.closed) {
        return;
      }
      this.start().catch((err) => {
        logger.error("Restart failed", {
          name: this.config.name,
          error: err.message,
        });
        this.emit("error", err);
      });
    }, delay);
  }

  /**
   * Calculate restart delay with backoff
   */
  private calculateRestartDelay(): number {
    const policy = this.config.restart;
    const baseDelay = policy?.delay ?? 1000;
    const backoff = policy?.backoff ?? "exponential";
    const maxDelay = policy?.maxDelay ?? 60000;

    let delay: number;
    if (backoff === "linear") {
      delay = baseDelay * this.restartCount;
    } else {
      delay = baseDelay * Math.pow(2, this.restartCount - 1);
    }

    return Math.min(delay, maxDelay);
  }

  /**
   * Check if a process is still alive
   *
   * @param pid - Process ID to check
   * @returns true if process exists, false otherwise
   */
  private isProcessAlive(pid: number): boolean {
    try {
      // Signal 0 doesn't kill the process, just checks if it exists
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return false;
    }
  }

  /**
   * Force cleanup when streams don't close properly
   * This is a last resort to prevent hangs
   */
  private forceExitCleanup(): void {
    // Manually trigger exit logic even if streams haven't closed
    const code = this.exitInfo?.code ?? -1;
    const signal = this.exitInfo?.signal ?? null;

    this._status = this.stopRequested || code === 0 ? "stopped" : "crashed";

    logger.warn("Force cleanup - emitting exit without waiting for streams", {
      name: this.config.name,
      code,
      signal,
      stdoutClosed: this.stdoutClosed,
      stderrClosed: this.stderrClosed,
    });

    // Emit exit with whatever logs we have
    const logs: ExitLogs = {
      stdout: [...this.pendingStdout],
      stderr: [...this.pendingStderr],
    };

    // Read before the exit event: a listener of it can set the flag (the circuit
    // breaker, through preventRestart) for an exit no stop asked for
    const stopRequested = this.stopRequested;
    this.emit("exit", code, signal, logs, stopRequested);
    if (stopRequested) {
      this.emit("stopped");
    }

    // Clear buffers
    this.resetBuffers();
  }

  /**
   * Reset internal buffers
   */
  private resetBuffers(): void {
    this.pendingStdout = [];
    this.pendingStderr = [];
    this.stdoutClosed = false;
    this.stderrClosed = false;
    this.exitInfo = undefined;
  }
}
