/**
 * Process Manager
 *
 * Manages processes using native child_process spawning.
 * Replaces PM2 with a simpler, more reliable implementation
 * that guarantees stdout capture before exit events.
 */

import { EventEmitter } from "events";
import {
  ManagedProcess,
  ProcessConfig,
  ProcessStatus,
  ExitLogs,
} from "./managed-process.js";
import { createContextLogger } from "../utils/logger.js";

const logger = createContextLogger("ProcessManager");

// Re-export types for convenience
export { ProcessConfig, ProcessStatus, ExitLogs } from "./managed-process.js";

/**
 * Result of a shutdown operation
 */
export interface ShutdownResult {
  stopped: string[];
  failed: { name: string; error: string }[];
}

/**
 * Events emitted by ProcessManager
 */
export interface ProcessManagerEvents {
  stdout: (name: string, data: string, timestamp: number) => void;
  stderr: (name: string, data: string, timestamp: number) => void;
  /** `stopRequested`: the process ended because a stop asked it to. */
  exit: (
    name: string,
    code: number | null,
    signal: string | null,
    logs: ExitLogs,
    stopRequested: boolean,
  ) => void;
  /** A stop ended the process or cancelled its pending restart (see ManagedProcess). */
  stopped: (name: string) => void;
  start: (name: string, pid: number) => void;
  restart: (name: string, attempt: number) => void;
  error: (name: string, error: Error) => void;
}

/**
 * ProcessManager class
 *
 * Manages a collection of ManagedProcess instances.
 * Provides lifecycle operations and event aggregation.
 *
 * @example
 * ```ts
 * const manager = new ProcessManager();
 *
 * manager.on('stdout', (name, data) => {
 *   console.log(`[${name}] ${data}`);
 * });
 *
 * await manager.startProcess({
 *   name: 'backend',
 *   command: 'npm start',
 *   cwd: '/app/backend',
 *   type: 'service'
 * });
 *
 * const processes = manager.listProcesses();
 * await manager.stopProcess('backend');
 * ```
 */
export class ProcessManager extends EventEmitter {
  private processes = new Map<string, ManagedProcess>();

  /** Set when shutdown() begins: from then on the manager starts nothing */
  private shutDown = false;

  constructor() {
    super();
  }

  /**
   * Start a new process
   *
   * @param config - Process configuration
   * @throws Error if process with same name already exists
   * @throws Error once shutdown() has begun (see there)
   *
   * @example
   * ```ts
   * await manager.startProcess({
   *   name: 'backend',
   *   command: 'npm start',
   *   cwd: '/app/backend',
   *   type: 'service'
   * });
   * ```
   */
  async startProcess(config: ProcessConfig): Promise<void> {
    if (this.shutDown) {
      throw new Error(
        `Process "${config.name}" not started: the process manager shut down`,
      );
    }

    // Check if process already exists
    if (this.processes.has(config.name)) {
      const existing = this.processes.get(config.name)!;
      if (existing.isRunning) {
        throw new Error(`Process "${config.name}" is already running`);
      }
      // Cancel a restart the old one waits for, or it would start again beside
      // the new one, no longer tracked here
      existing.preventRestart();
      // Remove stopped process to allow restart with new config
      this.processes.delete(config.name);
    }

    logger.info("Starting process", {
      name: config.name,
      command: config.command,
      type: config.type,
    });

    const managedProcess = new ManagedProcess(config);
    this.setupProcessListeners(managedProcess);
    this.processes.set(config.name, managedProcess);

    await managedProcess.start();
  }

  /**
   * Stop a running process
   *
   * @param name - Process name
   * @param force - If true, immediately use SIGKILL (default: false)
   * @param timeout - Timeout before force kill in ms (default: 5000)
   * @throws Error if process not found
   *
   * @example
   * ```ts
   * await manager.stopProcess('backend');
   * await manager.stopProcess('backend', true); // Force kill
   * ```
   */
  async stopProcess(
    name: string,
    force = false,
    timeout = 5000,
  ): Promise<void> {
    const process = this.processes.get(name);
    if (!process) {
      throw new Error(`Process "${name}" not found`);
    }

    logger.info("Stopping process", { name, force });
    await process.stop(force, timeout);
  }

  /**
   * Restart a process
   *
   * @param name - Process name
   * @param force - If true, use SIGKILL for the stop phase (default: false)
   * @throws Error if process not found
   * @throws Error if shutdown() begins before the process starts again: it
   *               stays stopped
   *
   * @example
   * ```ts
   * await manager.restartProcess('backend');
   * await manager.restartProcess('backend', true); // Force restart
   * ```
   */
  async restartProcess(name: string, force = false): Promise<void> {
    const process = this.processes.get(name);
    if (!process) {
      throw new Error(`Process "${name}" not found`);
    }

    logger.info("Restarting process", { name, force });
    await process.restart(force);
  }

  /**
   * Prevent a process from restarting (used by circuit breaker).
   * Works even if the process is in "crashed" or "restarting" state.
   */
  preventRestart(name: string): void {
    const process = this.processes.get(name);
    if (process) {
      process.preventRestart();
    }
  }

  /**
   * Delete a process (stop and remove from tracking)
   *
   * @param name - Process name
   *
   * @example
   * ```ts
   * await manager.deleteProcess('backend');
   * ```
   */
  async deleteProcess(name: string): Promise<void> {
    const process = this.processes.get(name);
    if (!process) {
      return; // Already deleted, no-op
    }

    // Also one that exited and waits to restart, or it starts again untracked
    if (process.isRunning || process.isRestartPending) {
      await process.stop();
    }

    this.processes.delete(name);
    logger.debug("Process deleted", { name });
  }

  /**
   * Get status of a specific process
   *
   * @param name - Process name
   * @returns Process status or undefined if not found
   *
   * @example
   * ```ts
   * const status = manager.getStatus('backend');
   * if (status?.status === 'running') {
   *   console.log('Backend is running');
   * }
   * ```
   */
  getStatus(name: string): ProcessStatus | undefined {
    return this.processes.get(name)?.status;
  }

  /**
   * List all processes
   *
   * @returns Array of process statuses
   *
   * @example
   * ```ts
   * const processes = manager.listProcesses();
   * console.log(`Found ${processes.length} processes`);
   * ```
   */
  listProcesses(): ProcessStatus[] {
    return Array.from(this.processes.values()).map((p) => p.status);
  }

  /**
   * Check if a process is running
   *
   * @param name - Process name
   * @returns True if process exists and is running
   *
   * @example
   * ```ts
   * if (manager.isRunning('backend')) {
   *   console.log('Backend is running');
   * }
   * ```
   */
  isRunning(name: string): boolean {
    return this.processes.get(name)?.isRunning ?? false;
  }

  /**
   * Check if a process has input enabled
   *
   * @param name - Process name
   * @returns True if process exists and has input enabled
   *
   * @example
   * ```ts
   * if (manager.hasInputEnabled('interactive-service')) {
   *   manager.writeInput('interactive-service', 'hello\n');
   * }
   * ```
   */
  hasInputEnabled(name: string): boolean {
    return this.processes.get(name)?.inputEnabled ?? false;
  }

  /**
   * Write input to a running process's stdin
   *
   * @param name - Process name
   * @param data - Data to write to stdin
   * @throws Error if process not found or input not enabled
   *
   * @example
   * ```ts
   * manager.writeInput('interactive-service', 'yes\n');
   * ```
   */
  writeInput(name: string, data: string): void {
    const process = this.processes.get(name);
    if (!process) {
      throw new Error(`Process "${name}" not found`);
    }
    process.writeInput(data);
  }

  /**
   * Set the completion status of a process (used by success_filter to override exit-code-based status)
   *
   * @param name - Process name
   * @param status - Completion status to set
   */
  setCompletionStatus(name: string, status: "success" | "failed"): void {
    const process = this.processes.get(name);
    if (process) {
      process.completionStatus = status;
    }
  }

  /**
   * Graceful shutdown of all processes
   *
   * From the moment it begins the manager starts nothing: startProcess() throws,
   * a restart in progress (restartProcess, a workflow's restart step) stops its
   * process and does not start it again, and no restart timer starts one.
   * Otherwise a process could start after the stops below had passed it, and
   * clearing the list would leave it running with nothing to track or stop it.
   *
   * @param timeout - Timeout for graceful shutdown per process (default: 5000ms)
   * @param reverseOrder - When provided, stop these processes sequentially in order,
   *                       then stop any remaining in parallel
   * @returns Result indicating which processes stopped and which failed
   *
   * @example
   * ```ts
   * const result = await manager.shutdown();
   * console.log('Stopped:', result.stopped);
   * console.log('Failed:', result.failed);
   * ```
   */
  async shutdown(
    timeout = 5000,
    reverseOrder?: string[],
  ): Promise<ShutdownResult> {
    this.shutDown = true;
    for (const p of this.processes.values()) {
      p.close();
    }

    logger.info("Shutting down all processes", {
      count: this.processes.size,
      reverseOrder,
    });

    const result: ShutdownResult = { stopped: [], failed: [] };
    const alreadyStopped = new Set<string>();

    // Phase 1: If reverseOrder provided, stop those processes sequentially
    if (reverseOrder && reverseOrder.length > 0) {
      for (const name of reverseOrder) {
        const proc = this.processes.get(name);
        if (!proc || !proc.isRunning) continue;

        try {
          await proc.stop(false, timeout);
          result.stopped.push(name);
        } catch (err: any) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          logger.warn("Error stopping process during ordered shutdown", {
            name,
            error: errorMsg,
          });
          result.failed.push({ name, error: errorMsg });
        }
        alreadyStopped.add(name);
      }
    }

    // Phase 2: Stop remaining running processes in parallel
    const remaining = Array.from(this.processes.values()).filter(
      (p) => p.isRunning && !alreadyStopped.has(p.name),
    );

    const stopPromises = remaining.map(async (p) => {
      try {
        await p.stop(false, timeout);
        result.stopped.push(p.name);
      } catch (err: any) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.warn("Error stopping process during shutdown", {
          name: p.name,
          error: errorMsg,
        });
        result.failed.push({ name: p.name, error: errorMsg });
      }
    });

    await Promise.all(stopPromises);

    // A process that exited and waits to restart is not running, so nothing above
    // stopped it. close() cancelled its restart; the stop marks it stopped, as
    // any stop of a pending restart does.
    for (const p of this.processes.values()) {
      if (p.isRestartPending) {
        await p.stop();
      }
    }

    // Clear all processes
    this.processes.clear();

    if (result.failed.length > 0) {
      logger.warn("Some processes failed to stop", { failed: result.failed });
    }

    logger.info("All processes shut down", {
      stopped: result.stopped.length,
      failed: result.failed.length,
    });

    return result;
  }

  /**
   * Get statuses of all instances of a base process name (matching `baseName#*` entries)
   *
   * @param baseName - The base process name (without instance suffix)
   * @returns Array of process statuses for all instances
   */
  getInstancesOf(baseName: string): ProcessStatus[] {
    const prefix = `${baseName}#`;
    return Array.from(this.processes.entries())
      .filter(([name]) => name === baseName || name.startsWith(prefix))
      .map(([, p]) => p.status);
  }

  /**
   * Check if any instance of a base process name is currently running
   *
   * @param baseName - The base process name (without instance suffix)
   * @returns True if any instance is running
   */
  isAnyInstanceRunning(baseName: string): boolean {
    const prefix = `${baseName}#`;
    for (const [name, process] of this.processes) {
      if ((name === baseName || name.startsWith(prefix)) && process.isRunning) {
        return true;
      }
    }
    return false;
  }

  /**
   * Stop all running instances of a base process name
   *
   * @param baseName - The base process name (without instance suffix)
   */
  async stopAllInstances(baseName: string): Promise<void> {
    const prefix = `${baseName}#`;
    const stopPromises: Promise<void>[] = [];
    for (const [name, process] of this.processes) {
      if (
        (name === baseName || name.startsWith(prefix)) &&
        (process.isRunning || process.isRestartPending)
      ) {
        stopPromises.push(process.stop());
      }
    }
    await Promise.all(stopPromises);
  }

  /**
   * Whether any instance of a base process name exited and waits to be restarted
   *
   * @param baseName - The base process name (without instance suffix)
   */
  isAnyInstanceRestartPending(baseName: string): boolean {
    const prefix = `${baseName}#`;
    for (const [name, process] of this.processes) {
      if (
        (name === baseName || name.startsWith(prefix)) &&
        process.isRestartPending
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Count of currently running instances of a base process name
   *
   * @param baseName - The base process name (without instance suffix)
   * @returns Number of running instances
   */
  runningInstanceCount(baseName: string): number {
    const prefix = `${baseName}#`;
    let count = 0;
    for (const [name, process] of this.processes) {
      if ((name === baseName || name.startsWith(prefix)) && process.isRunning) {
        count++;
      }
    }
    return count;
  }

  /**
   * Setup event listeners for a managed process
   */
  private setupProcessListeners(process: ManagedProcess): void {
    const name = process.name;

    process.on("stdout", (data: string, timestamp: number) => {
      this.emit("stdout", name, data, timestamp);
    });

    process.on("stderr", (data: string, timestamp: number) => {
      this.emit("stderr", name, data, timestamp);
    });

    process.on(
      "exit",
      (
        code: number | null,
        signal: string | null,
        logs: ExitLogs,
        stopRequested: boolean,
      ) => {
        this.emit("exit", name, code, signal, logs, stopRequested);
      },
    );

    process.on("stopped", () => {
      this.emit("stopped", name);
    });

    process.on("start", (pid: number) => {
      this.emit("start", name, pid);
    });

    process.on("restart", (attempt: number) => {
      this.emit("restart", name, attempt);
    });

    process.on("error", (error: Error) => {
      this.emit("error", name, error);
    });
  }
}
