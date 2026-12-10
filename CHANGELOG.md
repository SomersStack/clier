# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Workflow orchestration** (`type: "workflow"`) -- Sequential, triggerable chains of operations that coordinate multiple pipeline processes
  - 6 step actions: `run`, `stop`, `start`, `restart`, `await`, `emit`
  - Conditional step execution with `if` (process state checks, `not`/`all`/`any` logical operators)
  - Failure handling per-step or workflow-level: `abort`, `continue`, `skip_rest`
  - Workflow lifecycle events: `<name>:started`, `<name>:completed`, `<name>:failed`, `<name>:cancelled`
  - Auto-triggering via `trigger_on` events, with concurrency control (rejects if already running)
  - Configurable timeouts at workflow and step level
- `clier workflow run <name>` / `clier flow <name>` -- Trigger a workflow
- `clier workflow status [name]` -- View workflow status
- `clier workflow cancel <name>` -- Cancel a running workflow
- `clier workflow list` -- List all defined workflows
- `clier status` now includes a Workflows section when workflows are defined
- `restart` field on pipeline items with values `"always"`, `"on-failure"`, or `"never"` to control auto-restart behavior
  - Services default to `"on-failure"` (only restart on non-zero exit), matching Docker/systemd conventions
  - Services that exit cleanly (exit 0) with `"on-failure"` or `"never"` now emit `${name}:success` events
  - Supports interactive CLI processes that should not restart when the user quits
- `clier restart` - Full daemon restart with new PID (for when daemon itself is misbehaving)
- `clier status --watch` - Watch mode for live status updates with configurable refresh interval
- `clier reload --restart-manual` - Option to restart manually-started services during reload
- `clier input <process> <data>` - Send stdin input to running processes
- `clier events` - View event history from the running pipeline
- Alternate screen buffer for `status --watch` mode (cleaner terminal output)
- `clier watch` - Alias for `clier status -w` (live status updates)
- `clier refresh` - Alias for `clier reload --restart-manual`
- `clier kill <name>` - Alias for `clier service stop --force` (SIGKILL)
- `clier send <process> <data>` - Alias for `clier input`
- `clier stop <name>`, `clier restart <name>`, and `clier reload <name>` now target a specific service when given a name
- `clier stop`, `clier restart`, and `clier reload` with no args continue to operate on the entire daemon
- `clier restart` and `clier reload` now use `--config <path>` instead of positional argument for config path
- **Windows support**: the daemon listens on a named pipe per project (`\\.\pipe\clier-<hash>`) in place of `.clier/daemon.sock`; service commands run under Git for Windows' bash, or the one `CLIER_SHELL` names; and stopping a service ends, with `taskkill /T /F`, every process it started, found through an environment variable they all inherit (`CLIER_SERVICE_TAG`). What differs from macOS and Linux is listed under Windows in [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md#windows)

### Changed
- **Breaking**: Services now default to `restart: "on-failure"` instead of always restarting. Services that need restart on clean exit should set `restart: "always"`
- Improved documentation explaining difference between `reload` (fast, same daemon PID) vs `restart` (thorough, new daemon PID)

### Fixed
- ESM `require()` error in watcher causing `clier reload` to fail with "require is not defined"
- Updated `clier reload` description to clarify it keeps same daemon PID but restarts all processes
- The daemon failed to start when Clier was installed under a path containing a space or another character that URLs escape: it located its entry script through `URL.pathname`, which keeps escapes such as `%20`
- A process that Clier was asked to stop (by `clier service stop`, a restart, or a workflow's `stop` step) was taken for a crash: its exit logged "crashed with exit code NaN" (1 on Windows), emitted `<name>:crashed`, which starts the processes and workflows that trigger on it, and counted toward the circuit breaker when it exited with a code, as every stopped process does on Windows. Such an exit now logs that the process stopped, and does neither
- The package left out files the CLI reads: `docs/workflows.md`, which `clier docs workflows` and `clier docs all` print, and the stage templates and their scripts (`templates/stages/`), which `clier template` reads. It also shipped modules whose sources had been removed (1.5.0 held `dist/installer/`, `dist/cli/commands/trigger.js` and `dist/cli/utils/pm2-config.js`), since a build only added to `dist`. Each build now starts by removing `dist`, and the build's scripts run under `cmd.exe` on Windows, which has no `chmod`
- A service that had crashed and was waiting to be restarted came back after it was stopped: `clier service stop`, a workflow's `stop` step, `clier service remove`, `clier stop` and a config reload all left the restart timer running, since the service was not running when they reached it. The last three then started it again with nothing tracking it. A stop now cancels a pending restart
- Starting such a service, with `clier service start`, `clier service add`, a workflow's `start` or `restart` step, or a trigger, also left its restart timer running, so the old copy started again beside the new one. Nothing tracked it, and `clier stop` left it running. A start now cancels the pending restart
- A service whose `restart` is `"never"`, in the config or by `clier service add --restart never`, was still restarted when it failed: `"never"` became no restart policy, and a service with none restarts on failure. It now has one that turns restarting off
- A workflow step waiting for an event a stopped process would have emitted waited for its timeout, 10 minutes by default. Since a stop no longer emits `<name>:crashed`, that included a wait for the crash, which the stop had ended. Such a step now fails once each process that emits the event has been stopped while it waited. A restart keeps it waiting, as does a process that emits the event and has not started yet, or a workflow `emit` step that sends it
- A workflow that was running when clier stopped or reloaded its config went on running in the stopped pipeline until its timeout, 10 minutes by default, and then emitted `<name>:failed` into the reloaded one, starting the processes and workflows that trigger on it. `clier stop`, `clier restart` and `clier reload` now cancel every running workflow before they stop any process; a workflow cancelled this way takes no further step and emits no event
- A service that a workflow's `restart` step, or `clier service restart`, was stopping when `clier stop`, `clier restart` or `clier reload` began was started again once it had stopped, after the shutdown had passed it. Nothing tracked that copy: it kept running after clier stopped, or beside the reloaded pipeline's. A crashed service waiting to restart could start again the same way, when its restart came due while the shutdown was stopping the processes it stops last, all at once (instances of `allow_duplicates` tasks, services added with `clier service add`). Once clier begins to stop its processes it now starts none: a restart in progress leaves its service stopped, a pending restart is cancelled, and `clier service start`, `restart` or `add` sent meanwhile fails with `Process "<name>" not started: the process manager shut down`
- `clier workflow cancel` ended a workflow as failed when its step was waiting for an event and its `on_failure` was `"abort"`, the default: it emitted `<name>:failed` after `<name>:cancelled`, starting the processes and workflows that trigger on the failure, such as a rollback, and `clier workflow run` reported the workflow as failed. A cancelled workflow now ends as cancelled, whatever the step in progress does: it emits only `<name>:cancelled`, and no `on_failure` applies
- A line of output fired every process's `on_stdout` events whose pattern it matched, not only those of the process that printed it. Two services that print the same line, such as two ASP.NET apps printing "Now listening on:", each fired both ready events when either came up. A line is now tested against its own process's patterns only

## [0.1.0] - 2024-01-21

### Added

#### Core Features
- Event-driven process orchestration framework built on PM2
- Configuration schema with Zod validation
- Pipeline orchestrator for managing process dependencies
- Pattern matcher for log-based event detection
- Event bus for PM2 integration with automatic reconnection
- Process manager with PM2 abstraction layer

#### Safety Features
- Circuit breaker for failure detection and recovery
- Rate limiter using Bottleneck
- Debouncer for event throttling
- Comprehensive error handling across all modules
- Automatic PM2 reconnection with exponential backoff

#### CLI Tool
- `clier start` - Start pipeline from configuration
- `clier stop` - Stop all processes gracefully
- `clier status` - View process status
- `clier logs` - Stream process logs
- `clier reload` - Reload configuration
- `clier validate` - Validate configuration file

#### Logging
- Structured logging with Winston
- File logging with rotation (10MB max, 5 files)
- Context-aware loggers for different modules
- Separate error.log for error-level logs
- Configurable log levels via LOG_LEVEL environment variable

#### Testing
- 250+ unit tests covering all core modules
- Integration tests for CLI commands
- E2E tests for full pipeline scenarios
- Performance tests for throughput and latency
- Memory leak detection tests
- Platform-specific tests (macOS, Linux, Windows)

#### Documentation
- Comprehensive README with examples
- API documentation with JSDoc
- CLI usage guide
- Architecture documentation
- Example scenarios (lint-build-api, data-pipeline, multi-stage-build)

#### Performance
- Event processing: 100+ events/second
- Pattern matching: < 1ms per line for 10 patterns
- Event loop lag: < 30ms average
- Memory efficient: < 100MB for typical workloads
- Circuit breaker overhead: < 1ms per operation

### Technical Details
- TypeScript with full type safety
- ES modules (type: "module")
- Node.js 18+ required
- PM2 5.x integration
- Vitest for testing
- ESLint + Prettier for code quality

### Initial Release
This is the initial release of Clier, providing a solid foundation for PM2-based
process orchestration with event-driven pipelines.

[0.1.0]: https://github.com/yourusername/clier/releases/tag/v0.1.0
