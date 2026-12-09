import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventHandler } from "../../../src/core/event-handler.js";
import { PatternMatcher } from "../../../src/core/pattern-matcher.js";
import type { PipelineItem } from "../../../src/config/types.js";
import type { ClierEvent } from "../../../src/types/events.js";

describe("EventHandler", () => {
  let handler: EventHandler;
  let patternMatcher: PatternMatcher;

  const createPipelineItem = (
    overrides?: Partial<PipelineItem>,
  ): PipelineItem => ({
    name: "test-process",
    command: "npm test",
    type: "task",
    events: {
      on_stdout: [],
      on_stderr: true,
      on_crash: true,
    },
    ...overrides,
  });

  beforeEach(() => {
    patternMatcher = new PatternMatcher();
    handler = new EventHandler(patternMatcher);
  });

  describe("registerPipelineItem", () => {
    it("should register pipeline item with patterns", () => {
      const item = createPipelineItem({
        events: {
          on_stdout: [
            { pattern: "Server listening", emit: "backend:ready" },
            { pattern: "Database connected", emit: "backend:db-connected" },
          ],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      // Pattern matcher should have patterns registered
      expect(patternMatcher.getPatternCount()).toBe(2);
    });

    it("should register pipeline item without patterns", () => {
      const item = createPipelineItem({
        events: {
          on_stdout: [],
          on_stderr: false,
          on_crash: false,
        },
      });

      expect(() => handler.registerPipelineItem(item)).not.toThrow();
    });

    it("should compile regex patterns from strings", () => {
      const item = createPipelineItem({
        events: {
          on_stdout: [{ pattern: "Server.*ready", emit: "backend:ready" }],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      // Should be able to match regex pattern
      const matches = patternMatcher.match("Server is ready");
      expect(matches).toContain("backend:ready");
    });
  });

  describe("handleEvent - stdout pattern matching", () => {
    it("should emit custom events for matching stdout patterns", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [{ pattern: "Server listening", emit: "backend:ready" }],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:ready", (event) => emittedEvents.push(event));

      const stdoutEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stdout",
        data: "Server listening on port 3000",
        timestamp: Date.now(),
      };

      handler.handleEvent(stdoutEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:ready");
      expect(emittedEvents[0].processName).toBe("backend");
      expect(emittedEvents[0].type).toBe("custom");
    });

    it("should not emit another process's pattern event", () => {
      // Two services that print the same line when ready: each one's line must
      // fire only its own event
      for (const name of ["api", "web"]) {
        handler.registerPipelineItem(
          createPipelineItem({
            name,
            type: "service",
            events: {
              on_stdout: [{ pattern: "Now listening", emit: `${name}:ready` }],
              on_stderr: true,
              on_crash: true,
            },
          }),
        );
      }
      const emitted: string[] = [];
      handler.on("api:ready", (event) => emitted.push(event.name));
      handler.on("web:ready", (event) => emitted.push(event.name));

      handler.handleEvent({
        name: "api",
        processName: "api",
        type: "stdout",
        data: "Now listening on: https://localhost:7057",
        timestamp: Date.now(),
      });

      expect(emitted).toEqual(["api:ready"]);
    });

    it("should emit ALL matching events when multiple patterns match", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [
            { pattern: "Server", emit: "backend:server" },
            { pattern: "listening", emit: "backend:listening" },
            { pattern: "port", emit: "backend:port" },
          ],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: string[] = [];
      handler.on("backend:server", () => emittedEvents.push("backend:server"));
      handler.on("backend:listening", () =>
        emittedEvents.push("backend:listening"),
      );
      handler.on("backend:port", () => emittedEvents.push("backend:port"));

      const stdoutEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stdout",
        data: "Server listening on port 3000",
        timestamp: Date.now(),
      };

      handler.handleEvent(stdoutEvent);

      expect(emittedEvents).toContain("backend:server");
      expect(emittedEvents).toContain("backend:listening");
      expect(emittedEvents).toContain("backend:port");
      expect(emittedEvents).toHaveLength(3);
    });

    it("should not emit events for non-matching patterns", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [
            { pattern: "Database connected", emit: "backend:db-connected" },
          ],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:db-connected", (event) => emittedEvents.push(event));

      const stdoutEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stdout",
        data: "Server listening on port 3000",
        timestamp: Date.now(),
      };

      handler.handleEvent(stdoutEvent);

      expect(emittedEvents).toHaveLength(0);
    });
  });

  describe("handleEvent - task success (exit code 0)", () => {
    it("should emit {name}:success for task with exit code 0", () => {
      const item = createPipelineItem({
        name: "build",
        type: "task",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("build:success", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "build",
        type: "custom",
        data: 0, // exit code 0
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("build:success");
      expect(emittedEvents[0].type).toBe("success");
      expect(emittedEvents[0].data).toBe(0);
    });

    it("should not emit success for non-zero exit code", () => {
      const item = createPipelineItem({
        name: "build",
        type: "task",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("build:success", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "build",
        type: "custom",
        data: 1, // exit code 1
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(0);
    });

    it("should emit success for services with on-failure restart (default)", () => {
      const item = createPipelineItem({
        name: "backend",
        type: "service",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:success", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 0,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:success");
    });

    it("should not emit success for services with restart always", () => {
      const item = createPipelineItem({
        name: "backend",
        type: "service",
        restart: "always",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:success", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 0,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(0);
    });
  });

  describe("handleEvent - stderr", () => {
    it("should emit {name}:error on stderr when on_stderr is true", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:error", (event) => emittedEvents.push(event));

      const stderrEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stderr",
        data: "Error: Connection refused",
        timestamp: Date.now(),
      };

      handler.handleEvent(stderrEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:error");
      expect(emittedEvents[0].type).toBe("error");
      expect(emittedEvents[0].data).toBe("Error: Connection refused");
    });

    it("should not emit error on stderr when on_stderr is false", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [],
          on_stderr: false,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:error", (event) => emittedEvents.push(event));

      const stderrEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stderr",
        data: "Error: Connection refused",
        timestamp: Date.now(),
      };

      handler.handleEvent(stderrEvent);

      expect(emittedEvents).toHaveLength(0);
    });
  });

  describe("handleEvent - crash", () => {
    it("should emit {name}:crashed on process crash when on_crash is true", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:crashed", (event) => emittedEvents.push(event));

      // Exit code other than 0 for service indicates crash
      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 1, // non-zero exit code
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:crashed");
      expect(emittedEvents[0].type).toBe("crashed");
    });

    it("should not emit crashed when on_crash is false", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: false,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:crashed", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 1,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(0);
    });

    // A stop ends a process by signal on macOS and Linux, so with no exit code,
    // and on Windows, where taskkill /F ends it, with exit code 1
    describe.each([
      { os: "macOS and Linux", code: null, signal: "SIGTERM" },
      { os: "Windows", code: 1, signal: null },
    ])("when a stop ended the process ($os)", ({ code, signal }) => {
      const exitEvent = (stopRequested: boolean): ClierEvent => ({
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: { code, signal, stopRequested, stdout: [], stderr: [] },
        timestamp: Date.now(),
      });

      it("should emit no crashed event", () => {
        handler.registerPipelineItem(
          createPipelineItem({ name: "backend", type: "service" }),
        );
        const emittedEvents: ClierEvent[] = [];
        handler.on("backend:crashed", (event) => emittedEvents.push(event));
        handler.on("backend:success", (event) => emittedEvents.push(event));

        handler.handleEvent(exitEvent(true));

        expect(emittedEvents).toHaveLength(0);
      });

      it("should emit no crashed event when its success_filter did not match", () => {
        handler.registerPipelineItem(
          createPipelineItem({
            name: "backend",
            success_filter: { stdout_pattern: "Build succeeded" },
          }),
        );
        const emittedEvents: ClierEvent[] = [];
        handler.on("backend:crashed", (event) => emittedEvents.push(event));
        handler.on("backend:success", (event) => emittedEvents.push(event));

        handler.handleEvent(exitEvent(true));

        expect(emittedEvents).toHaveLength(0);
      });

      it("should still emit crashed for the same exit when no stop was requested", () => {
        handler.registerPipelineItem(
          createPipelineItem({ name: "backend", type: "service" }),
        );
        const emittedEvents: ClierEvent[] = [];
        handler.on("backend:crashed", (event) => emittedEvents.push(event));

        handler.handleEvent(exitEvent(false));

        expect(emittedEvents).toHaveLength(1);
        expect(emittedEvents[0].name).toBe("backend:crashed");
      });
    });
  });

  describe("default event emission behavior", () => {
    it("should emit error events by default when events config is omitted", () => {
      const item: PipelineItem = {
        name: "backend",
        command: "npm start",
        type: "service",
        // No events config at all
      };

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:error", (event) => emittedEvents.push(event));

      const stderrEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stderr",
        data: "Error: Connection refused",
        timestamp: Date.now(),
      };

      handler.handleEvent(stderrEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:error");
      expect(emittedEvents[0].type).toBe("error");
    });

    it("should emit crash events by default when events config is omitted", () => {
      const item: PipelineItem = {
        name: "backend",
        command: "npm start",
        type: "service",
        // No events config at all
      };

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:crashed", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 1,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:crashed");
      expect(emittedEvents[0].type).toBe("crashed");
    });

    it("should emit error events when on_stderr is not specified in events config", () => {
      const item: PipelineItem = {
        name: "backend",
        command: "npm start",
        type: "service",
        events: {
          on_stdout: [{ pattern: "ready", emit: "backend:ready" }],
          // on_stderr not specified - should default to true
          on_crash: false,
        },
      };

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:error", (event) => emittedEvents.push(event));

      const stderrEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stderr",
        data: "Warning: deprecated API",
        timestamp: Date.now(),
      };

      handler.handleEvent(stderrEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:error");
    });

    it("should emit crash events when on_crash is not specified in events config", () => {
      const item: PipelineItem = {
        name: "backend",
        command: "npm start",
        type: "service",
        events: {
          on_stdout: [],
          on_stderr: false,
          // on_crash not specified - should default to true
        },
      };

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("backend:crashed", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "backend",
        type: "custom",
        data: 1,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("backend:crashed");
    });
  });

  describe("getEventHistory", () => {
    it("should track event history", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [{ pattern: "ready", emit: "backend:ready" }],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const stdoutEvent: ClierEvent = {
        name: "backend",
        processName: "backend",
        type: "stdout",
        data: "Server is ready",
        timestamp: Date.now(),
      };

      handler.handleEvent(stdoutEvent);

      const history = handler.getEventHistory();
      expect(history.length).toBeGreaterThan(0);
    });

    it("should limit event history size", () => {
      const item = createPipelineItem({
        name: "backend",
        events: {
          on_stdout: [{ pattern: ".*", emit: "backend:log" }],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      // Emit many events
      for (let i = 0; i < 150; i++) {
        const event: ClierEvent = {
          name: "backend",
          processName: "backend",
          type: "stdout",
          data: `Log line ${i}`,
          timestamp: Date.now(),
        };
        handler.handleEvent(event);
      }

      const history = handler.getEventHistory();
      // Should be limited to 100 events
      expect(history.length).toBeLessThanOrEqual(100);
    });
  });

  describe("baseName resolution for instances", () => {
    it("should strip instance suffix from process name", () => {
      expect(EventHandler.baseName("worker#1")).toBe("worker");
      expect(EventHandler.baseName("worker#42")).toBe("worker");
      expect(EventHandler.baseName("worker")).toBe("worker");
    });

    it("should resolve worker#1 exit to worker config and emit worker:success", () => {
      const item = createPipelineItem({
        name: "worker",
        type: "task",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("worker:success", (event) => emittedEvents.push(event));

      // Event comes from instance "worker#1"
      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "worker#1",
        type: "custom",
        data: 0,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("worker:success");
      // The event processName in the emitted event uses the base name (from item.name)
      expect(emittedEvents[0].processName).toBe("worker");
    });

    it("should resolve worker#2 crash to worker config and emit worker:crashed", () => {
      const item = createPipelineItem({
        name: "worker",
        type: "task",
        events: {
          on_stdout: [],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("worker:crashed", (event) => emittedEvents.push(event));

      const exitEvent: ClierEvent = {
        name: "process:exit",
        processName: "worker#2",
        type: "custom",
        data: 1,
        timestamp: Date.now(),
      };

      handler.handleEvent(exitEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].name).toBe("worker:crashed");
      expect(emittedEvents[0].processName).toBe("worker");
    });

    it("should resolve instance stdout patterns to base name config", () => {
      const item = createPipelineItem({
        name: "worker",
        events: {
          on_stdout: [{ pattern: "done", emit: "worker:done" }],
          on_stderr: true,
          on_crash: true,
        },
      });

      handler.registerPipelineItem(item);

      const emittedEvents: ClierEvent[] = [];
      handler.on("worker:done", (event) => emittedEvents.push(event));

      const stdoutEvent: ClierEvent = {
        name: "worker#3",
        processName: "worker#3",
        type: "stdout",
        data: "task done",
        timestamp: Date.now(),
      };

      handler.handleEvent(stdoutEvent);

      expect(emittedEvents).toHaveLength(1);
      expect(emittedEvents[0].processName).toBe("worker");
    });
  });

  describe("on/emit", () => {
    it("should allow subscribing to events", () => {
      const callback = vi.fn();

      handler.on("test:event", callback);
      handler.emit("test:event", {
        name: "test:event",
        processName: "test",
        type: "custom",
        timestamp: Date.now(),
      });

      expect(callback).toHaveBeenCalled();
    });
  });
});
