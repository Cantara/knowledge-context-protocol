// Regression tests for the usage text and `kcp validate --strict`.
// - The bare npm name `kcp` is an unrelated package (a KCP/ARQ transport library): usage text
//   and next-step hints must name the scoped package, or `npx kcp ...` installs the wrong thing.
// - `validate` exits 0 on warnings by default (unchanged); `--strict` makes warnings fail.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runValidate } from "./validate.js";

describe("usage text names the scoped package", () => {
  for (const f of ["cli.ts", "init.ts"]) {
    it(`${f} has no bare "npx kcp <command>"`, () => {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
      expect(src).not.toMatch(/npx kcp (init|import-okf|validate|render|query|stats|sign)\b/);
    });
  }
});

describe("kcp validate --strict", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kcp-strict-"));
    file = join(dir, "knowledge.yaml");
    // one unit whose file does not exist: a warning, not an error
    writeFileSync(
      file,
      'kcp_version: "0.21"\nproject: t\nversion: 1.0.0\nupdated: "2026-12-07"\nunits:\n  - id: a\n    path: missing.md\n    intent: "What is a?"\n    scope: global\n    audience: [agent]\n'
    );
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("warning only: exit code unchanged without --strict", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    runValidate(file);
    expect(exit).not.toHaveBeenCalled();
  });

  it("warning only: exits 1 with --strict", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    runValidate(file, { strict: true });
    expect(exit).toHaveBeenCalledWith(1);
  });
});
