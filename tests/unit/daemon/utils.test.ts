/**
 * Unit tests for daemon utilities (probeSocket, daemonSocketPath)
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as net from "net";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { probeSocket, daemonSocketPath } from "../../../src/daemon/utils.js";

describe("probeSocket", () => {
  let tmpDir: string;
  let socketPath: string;
  let server: net.Server | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clier-utils-test-"));
    // Windows binds only named pipes, never a socket file (see daemonSocketPath).
    socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\${path.basename(tmpDir)}`
        : path.join(tmpDir, "test.sock");
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("should return true when a server is listening on the socket", async () => {
    server = await new Promise<net.Server>((resolve, reject) => {
      const s = net.createServer();
      s.listen(socketPath, () => resolve(s));
      s.on("error", reject);
    });

    const result = await probeSocket(socketPath, 500);
    expect(result).toBe(true);
  });

  it("should return false when no server is listening", async () => {
    const result = await probeSocket(socketPath, 500);
    expect(result).toBe(false);
  });

  // A named pipe cannot go stale (it disappears with its server), and no file
  // can be written at a pipe's name, so this has nothing to test on Windows.
  it.skipIf(process.platform === "win32")(
    "should return false when socket file exists but is stale",
    async () => {
      // Create a regular file (not a real socket)
      fs.writeFileSync(socketPath, "stale");

      const result = await probeSocket(socketPath, 500);
      expect(result).toBe(false);
    },
  );

  it("should return false within the timeout period when socket is not responding", async () => {
    const start = Date.now();
    const result = await probeSocket(socketPath, 200);
    const elapsed = Date.now() - start;

    expect(result).toBe(false);
    // Should not take much longer than the timeout
    expect(elapsed).toBeLessThan(1000);
  });

  it("should use default timeout of 500ms", async () => {
    const start = Date.now();
    const result = await probeSocket(socketPath);
    const elapsed = Date.now() - start;

    expect(result).toBe(false);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe("daemonSocketPath", () => {
  it("keeps the Unix socket under .clier on macOS and Linux", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(daemonSocketPath("/home/dev/app", platform)).toBe(
        path.join("/home/dev/app", ".clier", "daemon.sock"),
      );
    }
  });

  it("names a per-project pipe on Windows", () => {
    expect(daemonSocketPath("C:\\Dev\\app", "win32")).toMatch(
      /^\\\\\.\\pipe\\clier-[0-9a-f]{16}$/,
    );
  });

  it("gives every spelling of one Windows project the same pipe", () => {
    const pipe = daemonSocketPath("C:\\Dev\\app", "win32");

    expect(daemonSocketPath("c:\\dev\\APP", "win32")).toBe(pipe);
    expect(daemonSocketPath("C:\\Dev\\app\\", "win32")).toBe(pipe);
    expect(daemonSocketPath("C:/Dev/app", "win32")).toBe(pipe);
  });

  it("gives different Windows projects different pipes", () => {
    expect(daemonSocketPath("C:\\Dev\\app", "win32")).not.toBe(
      daemonSocketPath("C:\\Dev\\app2", "win32"),
    );
  });

  // The client and the daemon decide whether a daemon may be running with
  // fs.existsSync(socketPath). For a pipe that holds exactly while a server
  // listens on it, and this pins that.
  it.runIf(process.platform === "win32")(
    "is a pipe that exists exactly while a server listens on it (Windows)",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "clier-pipe-test-"));
      const pipe = daemonSocketPath(root);
      try {
        expect(fs.existsSync(pipe)).toBe(false);

        const server = await new Promise<net.Server>((resolve, reject) => {
          const s = net.createServer();
          s.listen(pipe, () => resolve(s));
          s.on("error", reject);
        });
        expect(fs.existsSync(pipe)).toBe(true);
        expect(await probeSocket(pipe)).toBe(true);

        await new Promise<void>((resolve) => server.close(() => resolve()));
        expect(fs.existsSync(pipe)).toBe(false);
        expect(await probeSocket(pipe)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
