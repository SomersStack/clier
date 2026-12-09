/**
 * The npm package: the scripts that build it, and the files it ships.
 *
 * Each build starts from an empty dist, or a module whose source is gone stays there
 * and is published: clier-ai 1.5.0 shipped ten. The build's scripts run under
 * cmd.exe, which runs npm's scripts on Windows, where neither rm nor chmod need be
 * on PATH. And the package holds every file the CLI reads at run time.
 */

import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf-8"),
) as { scripts: Record<string, string> };

/**
 * Run one of the package's npm scripts in `cwd` as npm runs it: under cmd.exe on
 * Windows, there with only node and Windows' own programs on PATH, and under sh
 * elsewhere.
 */
function runScript(name: string, cwd: string): void {
  const script = pkg.scripts[name];
  expect(script, `the ${name} script`).toBeTypeOf("string");
  if (process.platform !== "win32") {
    execSync(script, { cwd, stdio: "pipe", shell: "/bin/sh" });
    return;
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  env.PATH = [
    path.dirname(process.execPath),
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
  ].join(path.delimiter);
  execSync(script, {
    cwd,
    env,
    stdio: "pipe",
    shell: process.env.ComSpec ?? "cmd.exe",
  });
}

describe("the package's build scripts", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "clier-package-test-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("start each build from an empty dist", () => {
    // What a source that is gone leaves behind, as dist/installer/ was in 1.5.0
    const stale = path.join(dir, "dist", "installer", "retry.js");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "");

    runScript("prebuild", dir);
    expect(fs.existsSync(path.join(dir, "dist"))).toBe(false);

    // And the first build, with no dist yet
    runScript("prebuild", dir);
  });

  it("make the built CLI executable", () => {
    const cli = path.join(dir, "dist", "bin", "clier.js");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, "", { mode: 0o644 });

    runScript("postbuild", dir);
    if (process.platform !== "win32") {
      expect(fs.statSync(cli).mode & 0o111).toBe(0o111);
    }
  });
});

describe("the package's files", () => {
  it("include every file the CLI reads at run time", () => {
    const [packed] = JSON.parse(
      execSync("npm pack --dry-run --json --ignore-scripts", {
        cwd: root,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ) as [{ files: { path: string }[] }];
    const files = packed.files.map((file) => file.path);

    // What `clier docs` prints (src/cli/commands/docs.ts)
    const docs = [
      "docs/AGENTS.md",
      "docs/AGENTS-PIPELINE.md",
      "docs/workflows.md",
      "templates/agent-quick-start.md",
    ];
    // What `clier template` reads (src/templates/loader.ts): the index, each
    // template it lists, and the scripts those templates bundle
    const stages = path.join(root, "templates", "stages");
    const index = JSON.parse(
      fs.readFileSync(path.join(stages, "index.json"), "utf-8"),
    ) as { templates: string[] };
    const templates = [
      "templates/stages/index.json",
      ...index.templates.flatMap((id) => {
        const template = JSON.parse(
          fs.readFileSync(path.join(stages, `${id}.json`), "utf-8"),
        ) as { scripts?: { bundledScript?: string }[] };
        return [
          `templates/stages/${id}.json`,
          ...(template.scripts ?? [])
            .filter((script) => script.bundledScript)
            .map(
              (script) => `templates/stages/scripts/${script.bundledScript}`,
            ),
        ];
      }),
    ];

    expect(templates.length).toBeGreaterThan(1);
    const missing = [...docs, ...templates].filter(
      (file) => !files.includes(file),
    );
    expect(missing, "read by the CLI, missing from the package").toEqual([]);
  }, 30000);
});
