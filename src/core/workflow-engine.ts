/**
 * Workflow Engine
 *
 * Manages workflow registration, trigger evaluation, and sequential step execution.
 * Workflows are triggered by events or manually via CLI, and execute steps
 * that can start/stop/restart processes, await events, and emit custom events.
 */

import type {
  WorkflowItem,
  WorkflowStep,
  WorkflowCondition,
} from "../config/types.js";
import type { ClierEvent, EventHandlerFn } from "../types/events.js";
import type { ProcessManager } from "./process-manager.js";
import { EventHandler } from "./event-handler.js";
import type { Orchestrator } from "./orchestrator.js";
import { createContextLogger } from "../utils/logger.js";

const logger = createContextLogger("WorkflowEngine");

/** Default workflow timeout: 10 minutes */
const DEFAULT_WORKFLOW_TIMEOUT_MS = 600_000;

/** Status of a single workflow step */
export type WorkflowStepStatus = {
  index: number;
  action: string;
  process?: string;
  event?: string;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  error?: string;
  startedAt?: number;
  completedAt?: number;
};

/** Status of a workflow run */
export type WorkflowRunStatus = {
  name: string;
  status: "running" | "completed" | "failed" | "cancelled";
  triggeredBy?: string;
  startedAt: number;
  completedAt?: number;
  steps: WorkflowStepStatus[];
  currentStep: number;
  error?: string;
};

/** Public workflow status (includes definition info) */
export type WorkflowStatus = {
  name: string;
  manual: boolean;
  trigger_on: string[];
  on_failure: string;
  timeout_ms: number;
  stepCount: number;
  active?: WorkflowRunStatus;
};

/** Internal state for a running workflow */
interface WorkflowRun {
  workflow: WorkflowItem;
  status: WorkflowRunStatus;
  abortController: AbortController;
  promise: Promise<void>;
}

/** How long to retain completed run status for polling (30 seconds) */
const COMPLETED_RUN_RETENTION_MS = 30_000;

/** Why a wait failed once stops had ended every process that emits its event */
function stoppedBeforeEmitting(emitters: string[], eventName: string): string {
  const names = emitters.map((name) => `"${name}"`);
  if (names.length === 1) {
    return `${names[0]} was stopped before it emitted "${eventName}"`;
  }
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list} were stopped before any of them emitted "${eventName}"`;
}

export class WorkflowEngine {
  private workflows = new Map<string, WorkflowItem>();
  private activeRuns = new Map<string, WorkflowRun>();
  private lastCompletedRuns = new Map<string, WorkflowRunStatus>();
  private receivedEvents = new Map<string, Set<string>>();

  /** The awaits in progress, each told the name of every process a stop ends */
  private stopWatchers = new Set<(processName: string) => void>();

  /** Set by shutdown(): no workflow runs from then on */
  private shutDown = false;

  constructor(
    private processManager: ProcessManager,
    private eventHandler: EventHandler,
    private orchestrator: Orchestrator,
  ) {
    this.processManager.on("stopped", (name: string) => {
      for (const watcher of [...this.stopWatchers]) {
        watcher(name);
      }
    });
  }

  /**
   * Load workflow definitions from config
   */
  loadWorkflows(workflows: WorkflowItem[]): void {
    this.workflows.clear();
    this.receivedEvents.clear();

    for (const wf of workflows) {
      this.workflows.set(wf.name, wf);

      // Initialize trigger tracking for event-triggered workflows
      if (wf.trigger_on && wf.trigger_on.length > 0 && !wf.manual) {
        this.receivedEvents.set(wf.name, new Set());
      }

      logger.info("Registered workflow", {
        name: wf.name,
        steps: wf.steps.length,
        manual: wf.manual ?? false,
        trigger_on: wf.trigger_on,
      });
    }
  }

  /**
   * Handle an event from the event system — check if it triggers any workflows
   */
  handleEvent(event: ClierEvent): void {
    if (this.shutDown) {
      return;
    }
    for (const [name, wf] of this.workflows) {
      if (wf.manual || !wf.trigger_on || wf.trigger_on.length === 0) continue;

      const received = this.receivedEvents.get(name);
      if (!received) continue;

      if (wf.trigger_on.includes(event.name)) {
        received.add(event.name);

        // Check if all triggers are satisfied
        if (wf.trigger_on.every((t) => received.has(t))) {
          // Reset received events for re-triggering
          received.clear();

          // Don't trigger if already running
          if (this.activeRuns.has(name)) {
            logger.warn("Workflow already running, skipping trigger", { name });
            continue;
          }

          logger.info("All triggers satisfied for workflow", {
            name,
            triggeredBy: event.name,
          });
          this.triggerWorkflow(name, event.name).catch((err) => {
            logger.error("Failed to trigger workflow", {
              name,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
    }
  }

  /**
   * Trigger a workflow by name
   */
  async triggerWorkflow(name: string, triggeredBy?: string): Promise<void> {
    const wf = this.workflows.get(name);
    if (!wf) {
      throw new Error(`Workflow "${name}" not found`);
    }

    if (this.shutDown) {
      throw new Error(`Workflow "${name}" not started: the watcher stopped`);
    }

    if (this.activeRuns.has(name)) {
      throw new Error(`Workflow "${name}" is already running`);
    }

    const abortController = new AbortController();
    const status: WorkflowRunStatus = {
      name,
      status: "running",
      triggeredBy,
      startedAt: Date.now(),
      currentStep: 0,
      steps: wf.steps.map((step, i) => ({
        index: i,
        action: step.action,
        process: step.process,
        event: step.event,
        status: "pending",
      })),
    };

    const promise = this.executeWorkflow(wf, status, abortController);

    const run: WorkflowRun = { workflow: wf, status, abortController, promise };
    this.activeRuns.set(name, run);

    // Emit started event
    this.emitWorkflowEvent(name, "started");

    try {
      await promise;
    } finally {
      // Retain final status for CLI polling before removing from active
      this.lastCompletedRuns.set(name, { ...status });
      setTimeout(() => {
        this.lastCompletedRuns.delete(name);
      }, COMPLETED_RUN_RETENTION_MS);
      this.activeRuns.delete(name);
    }
  }

  /**
   * Cancel a running workflow
   *
   * It takes no further step. A step waiting for an event stops waiting, and
   * one that is stopping or starting a process finishes that first. The run
   * ends as cancelled, whatever that step does: it emits `<name>:cancelled`
   * and nothing else, and no `on_failure` applies, not even the default
   * "abort", which would emit `<name>:failed` and start what triggers on it.
   */
  async cancelWorkflow(name: string): Promise<void> {
    const run = this.activeRuns.get(name);
    if (!run) {
      throw new Error(`Workflow "${name}" is not running`);
    }

    // Before the abort, which fails the step in progress
    run.status.status = "cancelled";
    run.status.completedAt = Date.now();
    run.abortController.abort();

    // Emit cancelled event
    this.emitWorkflowEvent(name, "cancelled");

    logger.info("Workflow cancelled", { name });
  }

  /**
   * Cancel every running workflow, and start none from now on: the watcher is
   * stopping, and every process with it.
   *
   * A cancelled run takes no further step, applies no on_failure and emits no
   * event. Otherwise a stop that follows fails a step waiting for the stopped
   * process's event, and the next step, or a workflow triggered by
   * `<name>:failed`, starts a process in a pipeline that is gone, which nothing
   * then stops.
   */
  shutdown(): void {
    if (this.shutDown) {
      return;
    }
    this.shutDown = true;
    for (const [name, run] of this.activeRuns) {
      run.status.status = "cancelled";
      run.status.completedAt = Date.now();
      run.status.error = "Cancelled: the watcher stopped";
      run.abortController.abort();
      logger.info("Workflow cancelled: the watcher stopped", { name });
    }
  }

  /**
   * Get status of one or all workflows
   */
  getStatus(name?: string): WorkflowStatus | WorkflowStatus[] {
    if (name) {
      const wf = this.workflows.get(name);
      if (!wf) {
        throw new Error(`Workflow "${name}" not found`);
      }
      return this.buildStatus(wf);
    }

    return Array.from(this.workflows.values()).map((wf) =>
      this.buildStatus(wf),
    );
  }

  /**
   * List all workflow names
   */
  listWorkflows(): string[] {
    return Array.from(this.workflows.keys());
  }

  // --- Private methods ---

  private buildStatus(wf: WorkflowItem): WorkflowStatus {
    const active = this.activeRuns.get(wf.name);
    const lastCompleted = !active
      ? this.lastCompletedRuns.get(wf.name)
      : undefined;
    return {
      name: wf.name,
      manual: wf.manual ?? false,
      trigger_on: wf.trigger_on ?? [],
      on_failure: wf.on_failure ?? "abort",
      timeout_ms: wf.timeout_ms ?? DEFAULT_WORKFLOW_TIMEOUT_MS,
      stepCount: wf.steps.length,
      active: active?.status ?? lastCompleted,
    };
  }

  private async executeWorkflow(
    wf: WorkflowItem,
    status: WorkflowRunStatus,
    abortController: AbortController,
  ): Promise<void> {
    const workflowTimeout = wf.timeout_ms ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
    const workflowTimer = setTimeout(() => {
      abortController.abort();
    }, workflowTimeout);

    try {
      for (let i = 0; i < wf.steps.length; i++) {
        if (abortController.signal.aborted) {
          // Mark remaining steps as skipped
          for (let j = i; j < wf.steps.length; j++) {
            if (status.steps[j]!.status === "pending") {
              status.steps[j]!.status = "skipped";
            }
          }
          break;
        }

        status.currentStep = i;
        const step = wf.steps[i]!;
        const stepState = status.steps[i]!;

        // Evaluate condition
        if (step.if) {
          const conditionMet = this.evaluateCondition(step.if);
          if (!conditionMet) {
            stepState.status = "skipped";
            logger.debug("Step skipped due to condition", {
              workflow: wf.name,
              step: i,
              action: step.action,
            });
            continue;
          }
        }

        stepState.status = "running";
        stepState.startedAt = Date.now();

        try {
          await this.executeStep(step, abortController.signal);
          stepState.status = "completed";
          stepState.completedAt = Date.now();
        } catch (error) {
          stepState.status = "failed";
          stepState.completedAt = Date.now();
          stepState.error =
            error instanceof Error ? error.message : String(error);

          if (status.status === "cancelled") {
            // Cancelled, by cancelWorkflow() or shutdown(), whatever failed the
            // step: no on_failure, which could run another step or emit
            // <name>:failed, and start what triggers on it
            for (let j = i + 1; j < wf.steps.length; j++) {
              status.steps[j]!.status = "skipped";
            }
            return;
          }

          const failureAction = step.on_failure ?? wf.on_failure ?? "abort";

          logger.error("Workflow step failed", {
            workflow: wf.name,
            step: i,
            action: step.action,
            error: stepState.error,
            failureAction,
          });

          if (failureAction === "abort") {
            status.status = "failed";
            status.completedAt = Date.now();
            status.error = `Step ${i} (${step.action}) failed: ${stepState.error}`;

            // Mark remaining steps as skipped
            for (let j = i + 1; j < wf.steps.length; j++) {
              status.steps[j]!.status = "skipped";
            }

            this.emitWorkflowEvent(wf.name, "failed", { error: status.error });
            return;
          } else if (failureAction === "skip_rest") {
            for (let j = i + 1; j < wf.steps.length; j++) {
              status.steps[j]!.status = "skipped";
            }
            break;
          }
          // "continue" — just move to next step
        }
      }

      // If we get here without being set to failed/cancelled
      if (status.status === "running") {
        status.status = abortController.signal.aborted
          ? "cancelled"
          : "completed";
        status.completedAt = Date.now();

        if (status.status === "completed") {
          this.emitWorkflowEvent(wf.name, "completed");
        } else {
          status.error = "Workflow timed out";
          this.emitWorkflowEvent(wf.name, "failed", { error: status.error });
        }
      }
    } finally {
      clearTimeout(workflowTimer);
    }
  }

  private async executeStep(
    step: WorkflowStep,
    signal: AbortSignal,
  ): Promise<void> {
    switch (step.action) {
      case "run": {
        // Trigger the process via orchestrator
        await this.orchestrator.triggerStage(step.process!);

        // Determine default await event
        let awaitEvent = step.await;
        if (!awaitEvent) {
          // Default: tasks auto-await success, services don't
          const procStatus = this.processManager.getStatus(step.process!);
          if (procStatus?.type === "task") {
            awaitEvent = `${step.process}:success`;
          }
        }

        if (awaitEvent) {
          await this.awaitEvent(awaitEvent, step.timeout_ms, signal);
        }
        break;
      }

      case "stop": {
        // Stop all instances (including allow_duplicates instances like "worker#1", "worker#2"),
        // and cancel the restart of any that exited and waits to start again
        if (
          this.processManager.isAnyInstanceRunning(step.process!) ||
          this.processManager.isAnyInstanceRestartPending(step.process!)
        ) {
          await this.processManager.stopAllInstances(step.process!);
        } else if (this.processManager.isRunning(step.process!)) {
          await this.processManager.stopProcess(step.process!);
        }
        break;
      }

      case "start": {
        await this.orchestrator.triggerStage(step.process!);
        if (step.await) {
          await this.awaitEvent(step.await, step.timeout_ms, signal);
        }
        break;
      }

      case "restart": {
        if (this.processManager.isRunning(step.process!)) {
          await this.processManager.restartProcess(step.process!);
        } else {
          await this.orchestrator.triggerStage(step.process!);
        }
        if (step.await) {
          await this.awaitEvent(step.await, step.timeout_ms, signal);
        }
        break;
      }

      case "await": {
        await this.awaitEvent(step.event!, step.timeout_ms, signal);
        break;
      }

      case "emit": {
        const event: ClierEvent = {
          name: step.event!,
          processName: "workflow",
          type: "custom",
          data: step.data,
          timestamp: Date.now(),
        };
        this.eventHandler.emit(step.event!, event);
        break;
      }

      default:
        throw new Error(
          `Unknown workflow step action: ${(step as WorkflowStep).action}`,
        );
    }
  }

  private awaitEvent(
    eventName: string,
    timeoutMs: number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeout = timeoutMs ?? 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      // The processes that emit the event. Once each has been stopped during the
      // wait, and none runs again, it cannot come from them, and the step fails
      // rather than wait for a timeout. A workflow's emit step can still send
      // it, so stops do not end a wait for an event one emits.
      const emitters = this.eventHandler.emittersOf(eventName);
      const emittedByWorkflow = [...this.workflows.values()].some((wf) =>
        wf.steps.some((s) => s.action === "emit" && s.event === eventName),
      );
      const stoppedEmitters = new Set<string>();

      const cleanup = () => {
        settled = true;
        this.eventHandler.off(eventName, handler);
        this.stopWatchers.delete(onStopped);
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };

      const handler: EventHandlerFn = () => {
        cleanup();
        resolve();
      };

      const onAbort = () => {
        cleanup();
        reject(new Error("Workflow cancelled"));
      };

      const onStopped = (processName: string) => {
        const stopped = EventHandler.baseName(processName);
        if (!emitters.includes(stopped)) {
          return;
        }
        stoppedEmitters.add(stopped);
        // Judge once this stop is over: a restart starts the process again
        // straight after it, and keeps the step waiting
        setImmediate(() => {
          if (settled) {
            return;
          }
          // A process no stop reached during the wait can still emit, even one
          // not started yet, as can one that runs again or waits to restart
          const canStillEmit = emitters.some(
            (name) =>
              !stoppedEmitters.has(name) ||
              this.processManager.isAnyInstanceRunning(name) ||
              this.processManager.isAnyInstanceRestartPending(name),
          );
          if (canStillEmit) {
            return;
          }
          cleanup();
          reject(new Error(stoppedBeforeEmitting(emitters, eventName)));
        });
      };

      if (signal.aborted) {
        reject(new Error("Workflow cancelled"));
        return;
      }

      signal.addEventListener("abort", onAbort);
      this.eventHandler.on(eventName, handler);
      if (emitters.length > 0 && !emittedByWorkflow) {
        this.stopWatchers.add(onStopped);
      }

      if (timeout > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Timeout waiting for event "${eventName}" after ${timeout}ms`,
            ),
          );
        }, timeout);
      }
    });
  }

  private evaluateCondition(condition: WorkflowCondition): boolean {
    if ("process" in condition && "is" in condition) {
      // For "running" checks, also consider allow_duplicates instances
      if (condition.is === "running") {
        return this.processManager.isAnyInstanceRunning(condition.process);
      }
      const status = this.processManager.getStatus(condition.process);
      if (!status) {
        // Process not found — treat as stopped
        return condition.is === "stopped";
      }
      return status.status === condition.is;
    }

    if ("not" in condition) {
      return !this.evaluateCondition(condition.not);
    }

    if ("all" in condition) {
      return condition.all.every((c) => this.evaluateCondition(c));
    }

    if ("any" in condition) {
      return condition.any.some((c) => this.evaluateCondition(c));
    }

    return false;
  }

  private emitWorkflowEvent(
    name: string,
    suffix: "started" | "completed" | "failed" | "cancelled",
    data?: Record<string, unknown>,
  ): void {
    const eventName = `${name}:${suffix}`;
    const event: ClierEvent = {
      name: eventName,
      processName: name,
      type:
        suffix === "completed"
          ? "success"
          : suffix === "failed"
            ? "error"
            : "custom",
      data,
      timestamp: Date.now(),
    };

    logger.info("Emitting workflow event", { eventName });
    this.eventHandler.emit(eventName, event);
  }
}
