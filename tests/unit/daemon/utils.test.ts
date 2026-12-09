/**
 * Unit tests for daemon utilities (probeSocket, daemonSocketPath, socketExists)
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as net from "net";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  probeSocket,
  daemonSocketPath,
  socketExists,
} from "../../../src/daemon/utils.js";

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

  it.runIf(process.platform === "win32")(
    "gives a Windows project reached through a junction the same pipe",
    () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "clier-junction-"));
      const real = path.join(base, "real");
      const link = path.join(base, "link");
      fs.mkdirSync(real);
      fs.symlinkSync(real, link, "junction");
      try {
        expect(daemonSocketPath(link)).toBe(daemonSocketPath(real));
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    },
  );
});

describe("socketExists", () => {
  it.skipIf(process.platform === "win32")(
    "is whether the socket file exists on macOS and Linux",
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "clier-sock-test-"));
      const socketPath = path.join(root, "daemon.sock");
      try {
        expect(socketExists(socketPath)).toBe(false);
        fs.writeFileSync(socketPath, "");
        expect(socketExists(socketPath)).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // fs.existsSync opens a pipe, taking one of the connections its server keeps
  // ready: from the third check in a row it returned false for a live server.
  it.runIf(process.platform === "win32")(
    "finds a named pipe exactly while its server listens, without connecting to it",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "clier-pipe-test-"));
      const pipe = daemonSocketPath(root);
      let connections = 0;
      try {
        expect(socketExists(pipe)).toBe(false);

        const server = await new Promise<net.Server>((resolve, reject) => {
          const s = net.createServer(() => connections++);
          s.listen(pipe, () => resolve(s));
          s.on("error", reject);
        });
        const checks = Array.from({ length: 8 }, () => socketExists(pipe));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(checks).toEqual(Array(8).fill(true));
        expect(connections).toBe(0);

        await new Promise<void>((resolve) => server.close(() => resolve()));
        expect(socketExists(pipe)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
