/**
 * The integration tests' teardown: each removes the temporary folder its services
 * ran in. On Windows a process that taskkill has just ended can still hold that
 * folder for a moment, and a removal that does not retry then fails the test
 * with EBUSY, as status-logs.test.ts did once. So every recursive removal there
 * retries.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { describe, it, expect } from "vitest";

const integrationDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../integration",
);

function testFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return testFiles(file);
    }
    return entry.name.endsWith(".test.ts") ? [file] : [];
  });
}

/** Where the string literal that opens at `start` ends */
function endOfString(source: string, start: number): number {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") {
      i++;
    } else if (source[i] === quote) {
      return i;
    }
  }
  return source.length - 1;
}

/**
 * Where the parenthesis opened just before `start` closes, past the calls and
 * strings in between: the arguments of `rm(path.join(dir, ")"), ...)` end at
 * its last parenthesis, not its first.
 */
function closingParenthesis(source: string, start: number): number {
  let depth = 1;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      i = endOfString(source, i);
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return i;
    }
  }
  return source.length - 1;
}

/**
 * The calls in `source` that remove a folder recursively without retrying: rm,
 * rmSync, rmdir or rmdirSync, however reached (fs.rm, fs.promises.rmdir, ...),
 * given `recursive: true` and no `maxRetries`. rmdir and rmdirSync take both
 * options as rm does.
 */
function removalsWithoutRetries(source: string): string[] {
  const removals: string[] = [];
  for (const call of source.matchAll(/\brm(?:dir)?(?:Sync)?\s*\(/g)) {
    const start = call.index ?? 0;
    const end = closingParenthesis(source, start + call[0].length);
    const removal = source.slice(start, end + 1);
    if (
      /\brecursive\s*:\s*true\b/.test(removal) &&
      !/\bmaxRetries\s*:/.test(removal)
    ) {
      removals.push(removal);
    }
  }
  return removals;
}

describe("integration test teardown", () => {
  it("retries each recursive removal", () => {
    const files = testFiles(integrationDir);
    expect(files.length).toBeGreaterThan(0);

    const withoutRetries = files.flatMap((file) =>
      removalsWithoutRetries(fs.readFileSync(file, "utf-8")).map(
        (removal) => `${path.relative(integrationDir, file)}: ${removal}`,
      ),
    );

    expect(withoutRetries).toEqual([]);
  });

  describe("the check", () => {
    it.each([
      "await rm(tempDir, { recursive: true, force: true });",
      "await rm(path.join(a, b), { recursive: true });",
      'await rm(path.join(tempDir, ")"), { recursive: true, force: true });',
      "fs.rmSync(tempDir, { recursive: true, force: true });",
      "await fs.promises.rm(tempDir, {\n  recursive: true,\n  force: true,\n});",
      "await rmdir(tempDir, { recursive: true });",
      "fs.rmdirSync(tempDir, { recursive: true });",
      'fs.rmdirSync(path.join(tempDir, "logs"), { recursive: true });',
    ])("finds %j, and passes it once it retries", (removal) => {
      expect(removalsWithoutRetries(removal)).toHaveLength(1);

      const retrying = removal.replace(
        "recursive: true",
        "recursive: true, maxRetries: 10",
      );
      expect(removalsWithoutRetries(retrying)).toEqual([]);
    });

    it("passes over what does not remove a folder recursively", () => {
      const source = [
        "await rm(configPath);",
        "fs.rmdirSync(emptyDir);",
        "await rm(path.join(tempDir, 'recursive'), { force: true });",
        "confirm(tempDir, { recursive: true });",
        "await perform(tempDir, { recursive: true });",
      ].join("\n");

      expect(removalsWithoutRetries(source)).toEqual([]);
    });
  });
});
