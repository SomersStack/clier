/**
 * Unit tests for the shell ManagedProcess runs pipeline commands in
 * (resolveServiceShell, findGitBash, isMsysShell).
 *
 * They take the platform, PATH and a file-exists check as arguments, so the
 * Windows cases run on every OS. isMsysShell takes the probe that asks the shell, so
 * it too runs on every OS, except where it asks real programs.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  findGitBash,
  isMsysShell,
  resolveServiceShell,
} from "../../../src/core/managed-process.js";

/** A file-exists check that knows only these paths (case-insensitively, as Windows does). */
function onDisk(...files: string[]): (file: string) => boolean {
  const known = new Set(files.map((file) => file.toLowerCase()));
  return (file) => known.has(file.toLowerCase());
}

const SYSTEM32 = "C:\\Windows\\System32";
const WINDOWS_APPS = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps";
const GIT = "C:\\Program Files\\Git";

describe("findGitBash", () => {
  it("skips the WSL launchers in System32 and WindowsApps", () => {
    const exists = onDisk(
      `${SYSTEM32}\\bash.exe`,
      `${WINDOWS_APPS}\\bash.exe`,
      `${GIT}\\usr\\bin\\bash.exe`,
    );
    const PATH = [SYSTEM32, WINDOWS_APPS, `${GIT}\\usr\\bin`].join(";");

    expect(findGitBash(PATH, exists)).toBe(`${GIT}\\usr\\bin\\bash.exe`);
  });

  it("skips a launcher directory written with a trailing backslash", () => {
    const exists = onDisk(`${SYSTEM32}\\bash.exe`);

    expect(findGitBash(`${SYSTEM32}\\`, exists)).toBeUndefined();
  });

  it("finds Git's bash from git.exe when only Git's cmd directory is on PATH", () => {
    const exists = onDisk(
      `${SYSTEM32}\\bash.exe`,
      `${GIT}\\cmd\\git.exe`,
      `${GIT}\\bin\\bash.exe`,
    );

    expect(findGitBash(`${SYSTEM32};${GIT}\\cmd`, exists)).toBe(
      `${GIT}\\bin\\bash.exe`,
    );
  });

  it("finds Git's bash from the git.exe in mingw64\\bin", () => {
    const exists = onDisk(
      "D:\\Git\\mingw64\\bin\\git.exe",
      "D:\\Git\\bin\\bash.exe",
    );

    expect(findGitBash("D:\\Git\\mingw64\\bin", exists)).toBe(
      "D:\\Git\\bin\\bash.exe",
    );
  });

  it("returns undefined when only WSL's bash exists", () => {
    const exists = onDisk(`${SYSTEM32}\\bash.exe`, `${WINDOWS_APPS}\\bash.exe`);

    expect(findGitBash(`${SYSTEM32};${WINDOWS_APPS}`, exists)).toBeUndefined();
  });
});

describe("resolveServiceShell", () => {
  it("leaves macOS and Linux on the default shell, whatever CLIER_SHELL says", () => {
    const env = { PATH: "/usr/bin", CLIER_SHELL: "/bin/zsh" };

    expect(resolveServiceShell("darwin", env, () => true)).toBe(true);
    expect(resolveServiceShell("linux", env, () => true)).toBe(true);
  });

  it("uses Git's bash on Windows", () => {
    const exists = onDisk(
      `${SYSTEM32}\\bash.exe`,
      `${GIT}\\usr\\bin\\bash.exe`,
    );
    const env = { PATH: `${SYSTEM32};${GIT}\\usr\\bin` };

    expect(resolveServiceShell("win32", env, exists)).toBe(
      `${GIT}\\usr\\bin\\bash.exe`,
    );
  });

  it("prefers CLIER_SHELL on Windows", () => {
    const exists = onDisk(`${GIT}\\usr\\bin\\bash.exe`);
    const env = {
      PATH: `${GIT}\\usr\\bin`,
      CLIER_SHELL: "D:\\msys64\\usr\\bin\\bash.exe",
    };

    expect(resolveServiceShell("win32", env, exists)).toBe(
      "D:\\msys64\\usr\\bin\\bash.exe",
    );
  });

  it("falls back to cmd.exe on Windows when there is no Git bash", () => {
    expect(resolveServiceShell("win32", { PATH: SYSTEM32 }, onDisk())).toBe(
      true,
    );
  });
});

describe("isMsysShell", () => {
  /** A probe runner that gets this answer from the shell. */
  const answers = (stdout: string) => () => stdout;
  /** A probe runner whose shell exits with this status, or (null) never ran. */
  const fails = (status: number | null) => () => {
    throw Object.assign(new Error(`probe failed: ${status}`), { status });
  };
  const SCOOP_SHIM = "C:\\Users\\dev\\scoop\\shims\\bash.exe";

  it("asks the shell, and believes a Windows PID from /proc", () => {
    const msys = answers("winpid:4242\n");
    expect(isMsysShell(`${GIT}\\bin\\bash.exe`, msys)).toBe(true);
    expect(isMsysShell(`${GIT}\\usr\\bin\\dash.exe`, msys)).toBe(true);
    expect(isMsysShell("C:/msys64/usr/bin/bash", msys)).toBe(true);
    // Scoop's shim has no Git files beside it, but runs Git's bash
    expect(isMsysShell(SCOOP_SHIM, msys)).toBe(true);
  });

  it("reads only the winpid line of what the shell prints", () => {
    expect(
      isMsysShell(SCOOP_SHIM, answers("from BASH_ENV\r\nwinpid:7\r\n")),
    ).toBe(true);
    expect(isMsysShell(SCOOP_SHIM, answers("4242\n"))).toBe(false);
    expect(isMsysShell(SCOOP_SHIM, answers("winpid:\n"))).toBe(false);
  });

  it("says no for a shell that answers without a Windows PID, as WSL's does, or fails", () => {
    expect(isMsysShell(`${SYSTEM32}\\bash.exe`, answers(""))).toBe(false);
    expect(isMsysShell(SCOOP_SHIM, fails(2))).toBe(false);
    expect(isMsysShell(SCOOP_SHIM, fails(127))).toBe(false);
  });

  it("throws when the shell could not be asked, so that it can be asked again", () => {
    expect(() => isMsysShell(SCOOP_SHIM, fails(null))).toThrow("probe failed");
    expect(() => isMsysShell("C:\\no\\such\\dir\\bash.exe")).toThrow();
  });

  it("asks no bare name, cmd.exe or other shell", () => {
    let asked = 0;
    const counted = () => {
      asked++;
      return "winpid:4242\n";
    };
    expect(isMsysShell("bash", counted)).toBe(false);
    expect(isMsysShell(true, counted)).toBe(false);
    expect(isMsysShell(`${SYSTEM32}\\cmd.exe`, counted)).toBe(false);
    expect(isMsysShell(`${GIT}\\usr\\bin\\pwsh.exe`, counted)).toBe(false);
    expect(isMsysShell(`${GIT}\\git-bash.exe`, counted)).toBe(false);
    expect(asked).toBe(0);
  });

  describe.runIf(process.platform === "win32")(
    "on Windows, asking real programs",
    () => {
      const gitBash = findGitBash(process.env.PATH ?? "");
      let dir: string;

      beforeAll(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "clier-msys-probe-"));
      });

      afterAll(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      });

      it.runIf(gitBash !== undefined)(
        "says yes for Git's bash (needs Git's bash on PATH)",
        () => {
          expect(isMsysShell(gitBash!)).toBe(true);
        },
      );

      it("says no for a program that runs the probe and prints no Windows PID", () => {
        // cmd.exe ignores -c and exits 0, much as WSL's bash prints nothing
        const sh = path.join(dir, "sh.exe");
        fs.copyFileSync(
          path.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "cmd.exe",
          ),
          sh,
        );
        expect(isMsysShell(sh)).toBe(false);
      });

      it("says no for a program that fails the probe", () => {
        const bash = path.join(dir, "bash.exe");
        fs.copyFileSync(
          path.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "where.exe",
          ),
          bash,
        );
        expect(isMsysShell(bash)).toBe(false);
      });
    },
  );
});
