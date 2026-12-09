/**
 * Unit tests for the shell ManagedProcess runs pipeline commands in
 * (resolveServiceShell, findGitBash, isMsysShell).
 *
 * They take the platform, PATH and a file-exists check as arguments, so the
 * Windows cases run on every OS.
 */

import { describe, it, expect } from "vitest";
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
  const gitRuntime = `${GIT}\\usr\\bin\\msys-2.0.dll`;

  it("knows Git's bash and sh by the MSYS runtime, the launcher's in ..\\usr\\bin", () => {
    const disk = onDisk(gitRuntime);
    expect(isMsysShell(`${GIT}\\bin\\bash.exe`, disk)).toBe(true);
    expect(isMsysShell(`${GIT}\\usr\\bin\\bash.exe`, disk)).toBe(true);
    expect(isMsysShell(`${GIT}\\usr\\bin\\sh.exe`, disk)).toBe(true);
  });

  it("knows MSYS2's and Cygwin's bash", () => {
    expect(
      isMsysShell(
        "C:/msys64/usr/bin/bash",
        onDisk("C:\\msys64\\usr\\bin\\msys-2.0.dll"),
      ),
    ).toBe(true);
    expect(
      isMsysShell(
        "C:\\cygwin64\\bin\\bash.exe",
        onDisk("C:\\cygwin64\\bin\\cygwin1.dll"),
      ),
    ).toBe(true);
  });

  it("rejects WSL's bash, a bare name, cmd.exe and other shells", () => {
    const disk = onDisk(gitRuntime);
    expect(isMsysShell(`${SYSTEM32}\\bash.exe`, disk)).toBe(false);
    expect(isMsysShell("bash", disk)).toBe(false);
    expect(isMsysShell(true, disk)).toBe(false);
    expect(isMsysShell(`${SYSTEM32}\\cmd.exe`, disk)).toBe(false);
    expect(isMsysShell(`${GIT}\\usr\\bin\\pwsh.exe`, disk)).toBe(false);
  });
});
