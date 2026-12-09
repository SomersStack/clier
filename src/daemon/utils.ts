/**
 * Daemon Utilities
 *
 * Shared utilities for daemon socket management.
 */

import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { createHash } from "crypto";

const PIPE_NAMESPACE = "\\\\.\\pipe\\";

/**
 * The address of a project's daemon IPC socket.
 *
 * On macOS and Linux this is the Unix domain socket `<projectRoot>/.clier/daemon.sock`.
 * On Windows, `net.Server.listen()` binds only named pipes, and a filesystem path fails
 * with EACCES, so each project gets its own pipe instead, named from a hash of its root.
 * The daemon and every client derive the same name, so the root is first reduced to
 * one spelling: resolved, then (on Windows, when it exists) to the directory on disk
 * through junctions, symlinks and 8.3 short names, then lower-cased, because Windows
 * paths are case-insensitive. `C:\Dev\app`, `c:\dev\app\` and a junction to it are
 * the same project and must reach the same daemon. On macOS and Linux the socket file
 * is found through any of a directory's paths, so the root is used as given.
 *
 * @param projectRoot - The project root (the directory that holds `.clier/`)
 * @param platform - The platform to compute the address for (default: this one)
 * @returns The socket path, or on Windows the pipe name `\\.\pipe\clier-<hash>`
 */
export function daemonSocketPath(
  projectRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const key = realWindowsPath(projectRoot).toLowerCase();
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
    return `${PIPE_NAMESPACE}clier-${hash}`;
  }
  return path.join(projectRoot, ".clier", "daemon.sock");
}

function realWindowsPath(projectRoot: string): string {
  const resolved = path.win32.resolve(projectRoot);
  if (process.platform !== "win32") {
    return resolved;
  }
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Whether a daemon socket address is a Windows named pipe. A pipe is not a file: it
 * exists only while its server has it open, so it is never stale and never deleted.
 */
export function isNamedPipe(socketPath: string): boolean {
  return process.platform === "win32" && socketPath.startsWith(PIPE_NAMESPACE);
}

/**
 * Whether a daemon socket exists: the socket file on macOS and Linux, the named pipe
 * on Windows.
 *
 * `fs.existsSync` must not be used on a pipe: it opens it, which takes one of the few
 * connections the server keeps ready, and once those are taken (by two checks in a
 * row, or while the daemon is busy) it returns false for a daemon that is running.
 * Listing the pipe namespace opens nothing. It is listed with `fs.opendirSync`:
 * `fs.readdirSync` fails on it with ENOTDIR under Node 20.
 */
export function socketExists(socketPath: string): boolean {
  if (isNamedPipe(socketPath)) {
    const name = socketPath.slice(PIPE_NAMESPACE.length).toLowerCase();
    try {
      const pipes = fs.opendirSync(PIPE_NAMESPACE);
      try {
        for (let pipe = pipes.readSync(); pipe; pipe = pipes.readSync()) {
          if (pipe.name.toLowerCase() === name) {
            return true;
          }
        }
        return false;
      } finally {
        pipes.closeSync();
      }
    } catch {
      return fs.existsSync(socketPath);
    }
  }
  return fs.existsSync(socketPath);
}

/**
 * Probe the daemon's socket (a named pipe on Windows) to check if a live daemon
 * is listening.
 *
 * Attempts a brief connection to the socket path. If the connection
 * succeeds within the timeout, the socket is considered alive.
 *
 * @param socketPath - The socket address, from {@link daemonSocketPath}
 * @param timeoutMs - Connection timeout in milliseconds (default: 500)
 * @returns true if a process is listening on the socket, false otherwise
 */
export function probeSocket(
  socketPath: string,
  timeoutMs = 500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);

    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);

    socket.on("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });

    socket.on("error", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(false);
    });
  });
}
