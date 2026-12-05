import { describe, expect, it } from "vitest";
import { mutantsFor, renderRunForPrompt } from "./index.ts";

const diffFor = (file: string, added: string[]) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,${added.length} @@\n${added.map((l) => `+${l}`).join("\n")}\n`;

describe("deliberate bugs", () => {
  const FILE = [
    "import { tax } from './tax';",
    "// a comment with 1 < 2 && true",
    "export const refund = (n: number) => {",
    "  if (n >= 0 && n === max) return n + 1;",
    "  return false;",
    "};",
  ].join("\n");
  const added = FILE.split("\n");

  it("change one operator or literal at a time on changed lines, and leave comments, imports and arrows alone", () => {
    const ms = mutantsFor(diffFor("src/refund.ts", added), () => FILE);
    const changes = ms.map((m) => `${m.line}: ${m.from} → ${m.to}`);
    expect(changes).toEqual(expect.arrayContaining(["4: >= → <", "4: && → ||", "4: === → !==", "4: + → -", "4: 0 → 1", "4: 1 → 2", "5: false → true"]));
    expect(ms.every((m) => m.line !== 1 && m.line !== 2)).toBe(true); // import and comment untouched
    expect(ms.some((m) => m.from === ">" && m.line === 3)).toBe(false); // the `=>` arrow untouched
    const one = ms.find((m) => m.from === "===")!;
    expect(one.content.split("\n")[3]).toBe("  if (n >= 0 && n !== max) return n + 1;");
    expect(one.content.split("\n").filter((l, i) => l !== FILE.split("\n")[i])).toHaveLength(1); // exactly one change
  });

  it("spread across lines before taking a second bug from any line, and stop at the cap", () => {
    const ms = mutantsFor(diffFor("src/refund.ts", added), () => FILE, undefined, 2);
    expect(ms.map((m) => m.line)).toEqual([4, 5]);
  });

  it("only touch shipped code, and work for other languages", () => {
    expect(mutantsFor(diffFor("test/refund.test.ts", ["expect(1 + 1).toBe(2)"]), () => "expect(1 + 1).toBe(2)")).toEqual([]);
    expect(mutantsFor(diffFor("README.md", ["1 + 1"]), () => "1 + 1")).toEqual([]);
    const py = "def ok(a, b):\n    return a and b or True";
    const ms = mutantsFor(diffFor("app/ok.py", py.split("\n")), () => py);
    expect(ms.map((m) => `${m.from}→${m.to}`)).toEqual(expect.arrayContaining(["and→or", "or→and", "True→False"]));
  });

  it("are described to the verifier as facts", () => {
    const text = renderRunForPrompt({
      commands: [
        { name: "test", ok: true, exitCode: 0, timedOut: false, durationMs: 4200, outputTail: "" },
        { name: "smoke", ok: false, exitCode: 1, timedOut: false, durationMs: 900, outputTail: "boom\nexpected 2 got 3" },
      ],
      mutation: { baseline: "passed", total: 5, killed: 3, survived: [{ file: "src/a.ts", line: 4, from: "<", to: ">=" }], notRun: 1 },
    });
    expect(text).toContain("- test: passed in 4s");
    expect(text).toContain("- smoke: FAILED (exit 1) in 1s\n  last output:\n  boom\n  expected 2 got 3");
    expect(text).toContain("the tests caught 3 of 4 (1 not tried, out of time)");
    expect(text).toContain("  - src/a.ts:4: `<` → `>=`");
  });

  it("leave strings and prose alone: a bug in help text proves nothing about the tests", () => {
    const file = [
      'const usage = "retry 3 times && then stop";',
      "            [--max-diff-kb 300] [--recheck]",
      "const limit = 300;",
    ].join("\n");
    const ms = mutantsFor(diffFor("src/cli.ts", file.split("\n")), () => file);
    expect(ms.map((m) => `${m.line}: ${m.from} → ${m.to}`)).toEqual(["3: 300 → 301"]);
  });
});
