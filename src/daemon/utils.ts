/**
 * Daemon Utilities
 *
 * Shared utilities for daemon socket management.
 */

import * as net from "net";
import * as path from "path";
import { createHash } from "crypto";

/**
 * The address of a project's daemon IPC socket.
 *
 * On macOS and Linux this is the Unix domain socket `<projectRoot>/.clier/daemon.sock`.
 * On Windows, `net.Server.listen()` binds only named pipes, and a filesystem path fails
 * with EACCES, so each project gets its own pipe instead, named from a hash of its root.
 * The daemon and every client derive the same name. The root is resolved and
 * lower-cased first because Windows paths are case-insensitive: `C:\Dev\app` and
 * `c:\dev\app\` are the same project and must reach the same daemon.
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
    const key = path.win32.resolve(projectRoot).toLowerCase();
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\clier-${hash}`;
  }
  return path.join(projectRoot, ".clier", "daemon.sock");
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
