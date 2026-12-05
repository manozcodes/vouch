import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mutantsFor } from "@vouchdev/core";
import { describe, expect, it } from "vitest";
import { restoreInterrupted, runCommand, runMutation } from "./run-checks.ts";

const dir = () => mkdtempSync(join(tmpdir(), "vouch-run-"));
const write = (root: string, p: string, t: string) => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), t);
};
const diffFor = (file: string, text: string) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n${text.split("\n").map((l) => `+${l}`).join("\n")}\n`;

describe("running checks", () => {
  it("report pass, failure with the end of the output, and a timeout that stops the command", async () => {
    const root = dir();
    expect(await runCommand("ok", "node -e \"console.log('fine')\"", root, 10)).toMatchObject({ ok: true, exitCode: 0, timedOut: false, outputTail: "fine\n" });
    const bad = await runCommand("bad", "node -e \"console.error('expected 2 got 3'); process.exit(3)\"", root, 10);
    expect(bad).toMatchObject({ ok: false, exitCode: 3, timedOut: false });
    expect(bad.outputTail).toContain("expected 2 got 3");
    const started = Date.now();
    const slow = await runCommand("slow", "node -e \"setTimeout(() => {}, 60000)\"", root, 1);
    expect(slow).toMatchObject({ ok: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("deliberate bugs against the real tests", () => {
  const CALC = "module.exports = (n) => n >= 0;";
  /** A weak test: it checks 1 and -1, so moving the boundary from 0 to 1 goes unnoticed. */
  const TEST = "const ok = require('./src/calc.js');\nif (ok(1) !== true || ok(-1) !== false) process.exit(1);";
  const setup = () => {
    const root = dir();
    write(root, "src/calc.js", CALC);
    write(root, "test.js", TEST);
    return root;
  };

  it("count the bugs the tests catch, list the ones they miss, and always put the file back", async () => {
    const root = setup();
    const mutants = mutantsFor(diffFor("src/calc.js", CALC), (p) => readFileSync(join(root, p), "utf8"));
    expect(mutants.map((m) => `${m.from}→${m.to}`)).toEqual([">=→<", "0→1"]);
    const r = await runMutation(root, mutants, { test: { run: "node test.js", timeoutSec: 30 }, timeBudgetSec: 120 });
    expect(r).toEqual({ baseline: "passed", total: 2, killed: 1, survived: [{ file: "src/calc.js", line: 1, from: "0", to: "1" }], notRun: 0 });
    expect(readFileSync(join(root, "src/calc.js"), "utf8")).toBe(CALC);
    expect(existsSync(join(root, ".vouch/.cache/mutation-restore.json"))).toBe(false);
  });

  it("try nothing when the tests already fail, or when time runs out", async () => {
    const root = setup();
    const mutants = mutantsFor(diffFor("src/calc.js", CALC), (p) => readFileSync(join(root, p), "utf8"));
    const failing = await runMutation(root, mutants, { test: { run: "node -e \"process.exit(1)\"", timeoutSec: 30 }, timeBudgetSec: 120 });
    expect(failing).toMatchObject({ baseline: "failed", killed: 0, notRun: 2, reason: expect.stringContaining("fail before any deliberate bug") });
    let t = 0;
    const late = await runMutation(root, mutants, { test: { run: "node test.js", timeoutSec: 30 }, timeBudgetSec: 5, now: () => (t += 10_000) });
    expect(late).toMatchObject({ baseline: "passed", killed: 0, survived: [], notRun: 2 });
    expect(readFileSync(join(root, "src/calc.js"), "utf8")).toBe(CALC);
  });

  it("put back a file an interrupted run left with a bug in it", () => {
    const root = setup();
    write(root, "src/calc.js", "module.exports = (n) => n < 0;"); // the bug, left behind
    write(root, ".vouch/.cache/mutation-restore.json", JSON.stringify({ file: "src/calc.js", original: CALC }));
    expect(restoreInterrupted(root)).toBe("src/calc.js");
    expect(readFileSync(join(root, "src/calc.js"), "utf8")).toBe(CALC);
    expect(restoreInterrupted(root)).toBeUndefined();
  });
});
