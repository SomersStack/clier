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

describe("integration test teardown", () => {
  it("retries each recursive removal", () => {
    const files = testFiles(integrationDir);
    expect(files.length).toBeGreaterThan(0);

    const withoutRetries = files.flatMap((file) => {
      const removals =
        fs
          .readFileSync(file, "utf-8")
          .match(/\brm(?:Sync)?\([^)]*\brecursive:\s*true[^)]*\)/g) ?? [];
      return removals
        .filter((removal) => !/\bmaxRetries:/.test(removal))
        .map((removal) => `${path.relative(integrationDir, file)}: ${removal}`);
    });

    expect(withoutRetries).toEqual([]);
  });
});
