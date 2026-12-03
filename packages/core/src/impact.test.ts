import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeImpact, changedLiterals, changedSymbols, duplicateAdditions, GitReader, impactSignals, renderImpactForPrompt } from "./index.ts";

const fileDiff = (path: string, body: string, header = "") =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,3 @@${header ? ` ${header}` : ""}\n${body}\n`;

describe("changedSymbols", () => {
  it("finds declarations edited, removed or enclosing the hunk, in shipped code only", () => {
    const diff =
      fileDiff("src/refund.ts", "-export function refundAll(order) {\n+export function refundItems(order, items) {\n   return 0;", "") +
      fileDiff("src/cart.ts", "-  return total;\n+  return total - discount;", "function cartTotal(items) {") +
      fileDiff("src/cart.test.ts", "+function helperInTest() {}") +
      fileDiff("README.md", "+function notCode() {}");
    expect(changedSymbols(diff)).toEqual([
      { name: "refundAll", file: "src/refund.ts", removed: true },
      { name: "refundItems", file: "src/refund.ts", removed: false },
      { name: "cartTotal", file: "src/cart.ts", removed: false },
    ]);
  });
});

describe("impactSignals", () => {
  it("flags packaging, removed exports, changed literals and sensitive paths, but not fixtures", () => {
    const diff =
      fileDiff("packages/lib/package.json", '-  "type": "module",\n+  "main": "index.cjs",') +
      fileDiff("test/fixtures/pkg/package.json", '+  "type": "module",') +
      fileDiff("src/index.ts", "-export const oldName = 1;\n+export const newName = 1;") +
      fileDiff("src/config.ts", "-  timeout: 30,\n+  timeout: 60,") +
      fileDiff("src/auth/session.ts", "+const x = 1;") +
      fileDiff("pnpm-lock.yaml", "+  foo: 1.2.3");
    expect(impactSignals(diff)).toEqual([
      "packages/lib/package.json: changes how the package is loaded, built or resolved (main, type), which affects every consumer",
      "src/index.ts: removes public oldName",
      "src/index.ts: changes the public entry point's API",
      "src/config.ts: changes timeout from 30 to 60",
      "src/auth/session.ts: touches a sensitive area (auth, payments, security, migrations)",
      "pnpm-lock.yaml: dependency versions changed",
    ]);
  });

  it("reports only literals whose value changed", () => {
    expect(changedLiterals(["retries = 3;", "mode: 'skip',"], ["retries = 3;", "mode: 'run',", "fresh = true;"])).toEqual([
      { name: "mode", from: "'skip'", to: "'run'" },
    ]);
  });
});

describe("duplicateAdditions", () => {
  it("flags what the target branch landed meanwhile, and nothing when it hasn't", () => {
    const root = mkdtempSync(join(tmpdir(), "vouch-dup-"));
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
    const run = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.test.ts"), "import { mock } from './mock';\n\nsuite('a', () => {});\n");
    run("init", "-q", "-b", "main");
    run("add", ".");
    run("commit", "-q", "-m", "base");
    const base = run("rev-parse", "HEAD");
    // Another PR lands the same import on main after this branch started.
    writeFileSync(join(root, "src/a.test.ts"), "import { mock } from './mock';\nimport { IAccount } from './account';\n\nsuite('a', () => {});\n");
    run("commit", "-qam", "other PR");
    const tip = run("rev-parse", "HEAD");
    const git = new GitReader(["-C", root]);
    const diff = fileDiff("src/a.test.ts", " import { mock } from './mock';\n+import { IAccount } from './account';\n+import { Other } from './other';");

    expect(duplicateAdditions(git, tip, diff)).toEqual([
      "src/a.test.ts: this change imports IAccount, which the target branch already has in this file (another change landed it); merging would duplicate it and likely break the build",
    ]);
    expect(duplicateAdditions(git, base, diff)).toEqual([]);
    expect(analyzeImpact(git, base, diff, 12, tip).signals[0]).toContain("imports IAccount");
    expect(analyzeImpact(git, base, diff).signals).toEqual([]);
    // Indented "import" text (code inside a string fixture) isn't a module import.
    const fixture = fileDiff("src/a.test.ts", "+  const src = `\n+    import { IAccount } from './account';\n+  `;");
    expect(duplicateAdditions(git, tip, fixture)).toEqual([]);
    // Editing an existing import line (A → A, B) doesn't count A as a duplicate.
    const edit = fileDiff("src/a.test.ts", "-import { mock } from './mock';\n+import { mock, spy } from './mock';");
    expect(duplicateAdditions(git, tip, edit)).toEqual([]);
  });
});

describe("analyzeImpact", () => {
  it("counts other shipped files that reference the changed code at the base commit", () => {
    const root = mkdtempSync(join(tmpdir(), "vouch-impact-"));
    const write = (p: string, t: string) => {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), t);
    };
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
    write("src/price.ts", "export function priceWithTax(x) { return x * 1.2; }\n");
    write("src/cart.ts", "import { priceWithTax } from './price';\n");
    write("src/invoice.ts", "import { priceWithTax } from './price';\n");
    write("src/price.test.ts", "import { priceWithTax } from './price';\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: root, env });
    const git = new GitReader(["-C", root]);
    const sha = git.resolve("HEAD");

    const impact = analyzeImpact(git, sha, fileDiff("src/price.ts", "-export function priceWithTax(x) { return x * 1.2; }\n+export function priceWithTax(x) { return x * 1.25; }"));
    expect(impact.symbols).toEqual([{ name: "priceWithTax", file: "src/price.ts", dependents: 2, sample: ["src/cart.ts", "src/invoice.ts"] }]);
    expect(renderImpactForPrompt(impact)).toContain("- priceWithTax (src/price.ts): 2 file(s), e.g. src/cart.ts, src/invoice.ts");
  });
});
