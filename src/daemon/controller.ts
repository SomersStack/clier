/**
 * Daemon Controller
 *
 * Exposes Watcher functionality via RPC methods.
 * This is the bridge between the IPC layer and the Watcher.
 */

import type { Watcher } from "../watcher.js";
import type { ProcessStatus } from "../core/process-manager.js";
import type { LogEntry } from "../core/log-manager.js";
import type { ClierEvent } from "../types/events.js";
import type { WorkflowStatus } from "../core/workflow-engine.js";
import { createContextLogger } from "../utils/logger.js";

const logger = createContextLogger("DaemonController");

/**
 * Daemon status information
 */
export interface DaemonStatus {
  uptime: number;
  processCount: number;
  configPath: string;
  pid: number;
}

/**
 * Daemon health check result
 */
export interface DaemonHealth {
  healthy: boolean;
  uptime: number;
  pid: number;
  memory: {
    heapUsedMB: number;
    heapTotalMB: number;
    rssMB: number;
  };
  processes: {
    total: number;
    running: number;
    crashed: number;
    stopped: number;
  };
  checks: {
    processManager: boolean;
    eventHandler: boolean;
    orchestrator: boolean;
  };
}

/**
 * DaemonController class
 *
 * Provides RPC methods that CLI clients can call via the IPC server.
 * Each method corresponds to a daemon operation.
 */
export class DaemonController {
  private startTime = Date.now();

  constructor(private watcher: Watcher) {}

  /**
   * Health check - verify daemon is responsive
   */
  async ping(): Promise<{ pong: true }> {
    return { pong: true };
  }

  /**
   * List all processes managed by the daemon
   */
  async "process.list"(): Promise<ProcessStatus[]> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }
    return manager.listProcesses();
  }

  /**
   * Stop a specific process
   */
  async "process.stop"(params: {
    name: string;
    force?: boolean;
  }): Promise<{ success: true }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }
    await manager.stopProcess(params.name, params.force ?? false);

    // Log the stop command
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      const forceStr = params.force ? " (force)" : "";
      logManager.add(params.name, "command", `STOP${forceStr}`);
    }

    return { success: true };
  }

  /**
   * Restart a specific process
   */
  async "process.restart"(params: {
    name: string;
    force?: boolean;
  }): Promise<{ success: true }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }
    await manager.restartProcess(params.name, params.force ?? false);

    // Log the restart command
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      const forceStr = params.force ? " (force)" : "";
      logManager.add(params.name, "command", `RESTART${forceStr}`);
    }

    return { success: true };
  }

  /**
   * Add a new process to the pipeline
   */
  async "process.add"(params: {
    config: import("../core/managed-process.js").ProcessConfig;
  }): Promise<{ success: true }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }
    await manager.startProcess(params.config);

    // Log the add command
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      logManager.add(
        params.config.name,
        "command",
        `ADD: ${params.config.command}`,
      );
    }

    return { success: true };
  }

  /**
   * Delete a process from the pipeline
   */
  async "process.delete"(params: { name: string }): Promise<{ success: true }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }

    // Log the delete command before deletion (so we still have the process context)
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      logManager.add(params.name, "command", "DELETE");
    }

    await manager.deleteProcess(params.name);
    return { success: true };
  }

  /**
   * Start a pipeline stage by name
   *
   * Directly starts a stage, bypassing event triggers.
   * Works with manual stages and stages waiting for events.
   */
  async "process.start"(params: {
    name: string;
    initialInput?: string;
  }): Promise<{ success: true }> {
    // Validate input is enabled before starting if initialInput is provided
    if (params.initialInput) {
      const orchestrator = this.watcher.getOrchestrator();
      if (!orchestrator) {
        throw new Error("Orchestrator not initialized");
      }
      if (!orchestrator.hasStageInputEnabled(params.name)) {
        throw new Error(
          `Input not enabled for process "${params.name}". ` +
            `Enable it in clier-pipeline.json with: input: { enabled: true }`,
        );
      }
    }

    await this.watcher.triggerStage(params.name);

    // Log the start command
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      logManager.add(params.name, "command", "START");
    }

    // Write initial input to stdin after process has started
    if (params.initialInput) {
      const manager = this.watcher.getProcessManager();
      if (!manager) {
        throw new Error("ProcessManager not initialized");
      }
      manager.writeInput(params.name, params.initialInput + "\n");

      // Log the initial input
      if (logManager) {
        logManager.add(params.name, "command", `INPUT: ${params.initialInput}`);
      }
    }

    return { success: true };
  }

  /**
   * Write input to a running process's stdin
   *
   * Sends data to a process that has input enabled in its configuration.
   * The data is written directly to the process's stdin stream.
   */
  async "process.input"(params: {
    name: string;
    data: string;
    appendNewline?: boolean;
  }): Promise<{ success: true; bytesWritten: number }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }

    if (!manager.hasInputEnabled(params.name)) {
      throw new Error(
        `Input not enabled for process "${params.name}". ` +
          `Enable it in clier-pipeline.json with: input: { enabled: true }`,
      );
    }

    const data = params.appendNewline ? params.data + "\n" : params.data;
    manager.writeInput(params.name, data);

    // Log the input command
    const logManager = this.watcher.getLogManager();
    if (logManager) {
      // Strip trailing newline for cleaner display
      const displayData = params.data.replace(/\n$/, "");
      logManager.add(params.name, "command", `INPUT: ${displayData}`);
    }

    return { success: true, bytesWritten: data.length };
  }

  /**
   * Check if a process has input enabled
   */
  async "process.inputEnabled"(params: {
    name: string;
  }): Promise<{ enabled: boolean }> {
    const manager = this.watcher.getProcessManager();
    if (!manager) {
      throw new Error("ProcessManager not initialized");
    }

    return { enabled: manager.hasInputEnabled(params.name) };
  }

  /**
   * Query logs for a specific process
   */
  async "logs.query"(params: {
    name: string;
    lines?: number;
    since?: number;
  }): Promise<LogEntry[]> {
    const logManager = this.watcher.getLogManager();
    if (!logManager) {
      throw new Error("LogManager not initialized");
    }

    // Validate that the service/task exists in the pipeline
    const orchestrator = this.watcher.getOrchestrator();
    if (orchestrator && !orchestrator.hasStage(params.name)) {
      throw new Error(
        `Service or task "${params.name}" not found in pipeline. ` +
          `Use "clier status" to see available services and tasks.`,
      );
    }

    if (params.since !== undefined) {
      return logManager.getSince(params.name, params.since);
    }

    return logManager.getLastN(params.name, params.lines || 100);
  }

  /**
   * Clear logs for a specific process or all processes
   */
  async "logs.clear"(params: {
    name?: string;
  }): Promise<{ success: true; cleared: string[] }> {
    const logManager = this.watcher.getLogManager();
    if (!logManager) {
      throw new Error("LogManager not initialized");
    }

    const cleared: string[] = [];

    if (params.name) {
      // Clear logs for a specific process
      logManager.deleteLogFiles(params.name);
      cleared.push(params.name);
    } else {
      // Clear all process logs
      const processNames = logManager.getProcessNames();
      logManager.deleteAllLogFiles();
      cleared.push(...processNames);
    }

    return { success: true, cleared };
  }

  /**
   * Reload configuration
   */
  async "config.reload"(params: {
    configPath: string;
  }): Promise<{ success: true }> {
    // Stop current watcher
    await this.watcher.stop();

    // Restart with new config
    await this.watcher.start(params.configPath);

    return { success: true };
  }

  /**
   * Reload configuration with option to restart manually triggered services
   *
   * When restartManualServices is true, any services that were manually started
   * (via `clier service start`) will be re-triggered after the reload completes.
   */
  async "config.clearReload"(params: {
    configPath: string;
    restartManualServices?: boolean;
  }): Promise<{ success: true; restartedServices: string[] }> {
    // Get manually triggered services before reload (if we need to restart them)
    const manualServices = params.restartManualServices
      ? this.watcher.getManuallyTriggeredProcesses()
      : [];

    // Stop current watcher
    await this.watcher.stop();

    // Restart with new config
    await this.watcher.start(params.configPath);

    // Re-trigger manually started services if requested
    const restartedServices: string[] = [];
    if (params.restartManualServices && manualServices.length > 0) {
      for (const serviceName of manualServices) {
        try {
          await this.watcher.triggerStage(serviceName);
          restartedServices.push(serviceName);
        } catch (error) {
          // Log but continue - service might not exist in new config
          console.error(
            `Failed to restart manual service "${serviceName}":`,
            error,
          );
        }
      }
    }

    return { success: true, restartedServices };
  }

  /**
   * Get daemon status
   */
  async "daemon.status"(): Promise<DaemonStatus> {
    const manager = this.watcher.getProcessManager();
    const processes = manager?.listProcesses() || [];

    return {
      uptime: Date.now() - this.startTime,
      processCount: processes.length,
      configPath: process.env.CLIER_CONFIG_PATH || "",
      pid: process.pid,
    };
  }

  /**
   * Rich health check with component status and resource usage
   */
  async "daemon.health"(): Promise<DaemonHealth> {
    const manager = this.watcher.getProcessManager();
    const eventHandler = this.watcher.getEventHandler();
    const orchestrator = this.watcher.getOrchestrator();
    const processes = manager?.listProcesses() || [];

    const mem = process.memoryUsage();

    const checks = {
      processManager: !!manager,
      eventHandler: !!eventHandler,
      orchestrator: !!orchestrator,
    };

    return {
      healthy: Object.values(checks).every(Boolean),
      uptime: Date.now() - this.startTime,
      pid: process.pid,
      memory: {
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        rssMB: Math.round(mem.rss / 1024 / 1024),
      },
      processes: {
        total: processes.length,
        running: processes.filter((p) => p.status === "running").length,
        crashed: processes.filter((p) => p.status === "crashed").length,
        stopped: processes.filter((p) => p.status === "stopped").length,
      },
      checks,
    };
  }

  /**
   * Shutdown the daemon gracefully
   */
  async "daemon.shutdown"(): Promise<{ success: true }> {
    // Trigger graceful shutdown, through the daemon's own SIGTERM handler
    if (process.platform === "win32") {
      // Windows has no signals to deliver: process.kill(pid, "SIGTERM") terminates
      // the process outright. The daemon died before replying, without stopping
      // its services, which kept running and holding their ports. Emitting the
      // event runs the same handler, once this reply has been written.
      setImmediate(() => process.emit("SIGTERM", "SIGTERM"));
    } else {
      process.kill(process.pid, "SIGTERM");
    }
    return { success: true };
  }

  /**
   * Get daemon logs (from Winston log files)
   */
  async "daemon.logs"(params: {
    lines?: number;
    level?: "combined" | "error";
  }): Promise<string[]> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const { findProjectRoot } = await import("../utils/project-root.js");

    const projectRoot = findProjectRoot();
    if (!projectRoot) {
      throw new Error("Could not find project root");
    }

    const logFile = params.level === "error" ? "error.log" : "combined.log";
    const logPath = path.join(projectRoot, ".clier", "logs", logFile);

    try {
      const content = await fs.readFile(logPath, "utf-8");
      const lines = content.trim().split("\n").filter(Boolean);
      const limit = params.lines || 100;

      // Return last N lines
      return lines.slice(-limit);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Clear daemon logs (combined.log and/or error.log)
   */
  async "daemon.logs.clear"(params: {
    level?: "combined" | "error" | "all";
  }): Promise<{ success: true; cleared: string[] }> {
    const fs = await import("fs/promises");
    const path = await import("path");
    const { findProjectRoot } = await import("../utils/project-root.js");

    const projectRoot = findProjectRoot();
    if (!projectRoot) {
      throw new Error("Could not find project root");
    }

    const logsDir = path.join(projectRoot, ".clier", "logs");
    const cleared: string[] = [];
    const level = params.level || "all";

    const filesToClear: string[] = [];
    if (level === "all" || level === "combined") {
      filesToClear.push("combined.log");
    }
    if (level === "all" || level === "error") {
      filesToClear.push("error.log");
    }

    for (const file of filesToClear) {
      const logPath = path.join(logsDir, file);
      try {
        await fs.unlink(logPath);
        cleared.push(file);
      } catch (error) {
        // Ignore if file doesn't exist
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }
      }
    }

    return { success: true, cleared };
  }

  /**
   * Emit a custom event to trigger waiting pipeline stages
   *
   * This allows CLI or agents to manually emit events that would normally
   * come from process output patterns. Stages with matching trigger_on
   * will be started if all their dependencies are satisfied.
   */
  async "event.emit"(params: {
    eventName: string;
    data?: string | Record<string, unknown>;
  }): Promise<{ success: true; triggeredStages: string[] }> {
    const triggeredStages = await this.watcher.emitEvent(
      params.eventName,
      params.data,
    );
    return { success: true, triggeredStages };
  }

  /**
   * Query event history
   *
   * Returns recent events that have been processed by the event handler.
   * Supports filtering by process name, event type, event name, and time.
   */
  async "events.query"(params: {
    processName?: string;
    eventType?:
      | "success"
      | "error"
      | "crashed"
      | "custom"
      | "stdout"
      | "stderr";
    eventName?: string;
    lines?: number;
    since?: number;
  }): Promise<ClierEvent[]> {
    const eventHandler = this.watcher.getEventHandler();
    if (!eventHandler) {
      throw new Error("EventHandler not initialized");
    }

    let events = eventHandler.getEventHistory();

    // Filter by process name
    if (params.processName) {
      events = events.filter((e) => e.processName === params.processName);
    }

    // Filter by event type
    if (params.eventType) {
      events = events.filter((e) => e.type === params.eventType);
    }

    // Filter by event name (supports partial matching)
    if (params.eventName) {
      const pattern = params.eventName.toLowerCase();
      events = events.filter((e) => e.name.toLowerCase().includes(pattern));
    }

    // Filter by timestamp (since)
    if (params.since !== undefined) {
      events = events.filter((e) => e.timestamp >= params.since!);
    }

    // Limit number of results (default 100)
    const limit = params.lines || 100;
    if (events.length > limit) {
      events = events.slice(-limit);
    }

    return events;
  }

  /**
   * Get stage mappings (process name → stage name)
   *
   * Returns a record mapping process names to their containing stage names.
   * Processes not in a stage will not appear in this map.
   */
  async "stages.map"(): Promise<Record<string, string>> {
    const stageMap = this.watcher.getStageMap();
    return stageMap ? Object.fromEntries(stageMap) : {};
  }

  /**
   * Start a workflow by name (non-blocking)
   *
   * Triggers the workflow and returns immediately. Use workflow.status to poll progress.
   */
  async "workflow.start"(params: { name: string }): Promise<{ success: true }> {
    const engine = this.watcher.getWorkflowEngine();
    if (!engine) {
      throw new Error("WorkflowEngine not initialized");
    }
    // Fire-and-forget: start but don't await
    engine.triggerWorkflow(params.name, "manual").catch((err) => {
      // Error will be captured in workflow status
      logger.error("Workflow failed", {
        name: params.name,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return { success: true };
  }

  /**
   * Trigger a workflow by name
   */
  async "workflow.run"(params: { name: string }): Promise<{ success: true }> {
    const engine = this.watcher.getWorkflowEngine();
    if (!engine) {
      throw new Error("WorkflowEngine not initialized");
    }
    await engine.triggerWorkflow(params.name, "manual");
    return { success: true };
  }

  /**
   * Cancel a running workflow
   */
  async "workflow.cancel"(params: {
    name: string;
  }): Promise<{ success: true }> {
    const engine = this.watcher.getWorkflowEngine();
    if (!engine) {
      throw new Error("WorkflowEngine not initialized");
    }
    await engine.cancelWorkflow(params.name);
    return { success: true };
  }

  /**
   * Get status of a specific workflow
   */
  async "workflow.status"(params: { name: string }): Promise<WorkflowStatus> {
    const engine = this.watcher.getWorkflowEngine();
    if (!engine) {
      throw new Error("WorkflowEngine not initialized");
    }
    return engine.getStatus(params.name) as WorkflowStatus;
  }

  /**
   * List all workflows and their status
   */
  async "workflow.list"(): Promise<WorkflowStatus[]> {
    const engine = this.watcher.getWorkflowEngine();
    if (!engine) {
      throw new Error("WorkflowEngine not initialized");
    }
    return engine.getStatus() as WorkflowStatus[];
  }
}
