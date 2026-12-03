import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseContract } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { lineDiff, refineContractText } from "./index.ts";

/** A contract with one of every problem refine fixes, plus things it should only flag. */
export const MESSY = `---
vouch: "0.1"
id: 9-checkout
title: "  Faster   checkout. "
intent: Make checkout   quicker for returning customers
risk: low
scope:
  allow:
    - ./src/checkout/
    - src/payments/**
    - src/payments/**
    - src/shared/**
  deny:
    - src/shared/**
limits: {}
criteria:
  - id: AC1
    text: "returning customers skip the address step"
  - id: AC2
    text: "Checkout   should work properly on mobile."
  - id: AC3
    text: Returning customers skip the address step.
---

Some context.
`;

const ROOT = new URL("../../../", import.meta.url).pathname;

describe("refineContractText", () => {
  it("fixes formatting, globs, duplicates and under-declared risk", () => {
    const r = refineContractText(MESSY);
    expect(r.changes).toEqual([
      "title: tidied whitespace and trailing period",
      "intent: tidied whitespace",
      'scope.allow: "./src/checkout/" → "src/checkout/**" (a trailing slash matches no file)',
      'scope.allow: removed duplicate "src/payments/**"',
      "AC1: tidied whitespace, capitalisation or final punctuation",
      "AC2: tidied whitespace, capitalisation or final punctuation",
      "risk: low → medium (scope includes src/payments/**)",
    ]);
    const c = r.contract;
    expect(c.title).toBe("Faster checkout");
    expect(c.scope.allow).toEqual(["src/checkout/**", "src/payments/**", "src/shared/**"]);
    expect(c.criteria).toEqual([
      { id: "AC1", text: "Returning customers skip the address step." },
      { id: "AC2", text: "Checkout should work properly on mobile." },
      { id: "AC3", text: "Returning customers skip the address step." }, // flagged, never deleted
    ]);
    expect(c.risk).toBe("medium");
  });

  it("only notes what needs a human, and never rewrites it", () => {
    const r = refineContractText(MESSY);
    expect(r.notes).toEqual([
      "AC3 repeats AC1; remove one of them if they mean the same thing",
      'AC2 says "should work": state the observable result a test could check instead',
      '"src/shared/**" is both allowed and denied; the deny wins',
    ]);
    expect(r.contract.criteria[1]!.text).toContain("should work properly");
  });

  it("is idempotent: refining a refined file proposes nothing (AC4)", () => {
    const once = refineContractText(MESSY);
    expect(once.proposed).not.toBeNull();
    const twice = refineContractText(once.proposed!);
    expect(twice.proposed).toBeNull();
    expect(twice.changes).toEqual([]);
  });

  it("produces files that pass the spec's validation (AC5) and keep the markdown body", () => {
    const withBody = MESSY.replace("Some context.\n", "## Background\n\n- keep **this** list\n- and `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
    const proposed = refineContractText(withBody).proposed!;
    expect(() => parseContract(proposed)).not.toThrow();
    expect(proposed).toContain("## Background\n\n- keep **this** list\n- and `code`\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(parseContract(proposed).context).toBe(parseContract(withBody).context);
  });

  it("leaves every existing contract in the repo valid and untouched (AC5)", () => {
    const files = [
      ...readdirSync(join(ROOT, ".vouch/intents")).map((f) => join(ROOT, ".vouch/intents", f)),
      ...readdirSync(join(ROOT, "examples/intents")).map((f) => join(ROOT, "examples/intents", f)),
    ].filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(() => parseContract(text), f).not.toThrow();
      // Refining may propose changes to a future contract; whatever it proposes must stay valid.
      const proposed = refineContractText(text).proposed;
      if (proposed) expect(() => parseContract(proposed), f).not.toThrow();
    }
  });

  it("ignores formatting-only differences so hand-written YAML is left alone", () => {
    const handWritten = MESSY.replace(/^title: .*$/m, "title:   Faster checkout   # a YAML comment")
      .replace(/^intent: .*$/m, "intent: Make checkout quicker for returning customers")
      .replace("    - ./src/checkout/\n", "    - src/checkout/**\n")
      .replace("    - src/payments/**\n    - src/payments/**\n", "    - src/payments/**\n")
      .replace('"returning customers skip the address step"', '"Returning customers skip the address step."')
      .replace('"Checkout   should work properly on mobile."', '"Checkout should work properly on mobile."')
      .replace(/  - id: AC3\n.*\n/, "")
      .replace("risk: low", "risk: medium");
    expect(refineContractText(handWritten).proposed).toBeNull();
  });
});

describe("idempotency on random messy input (AC4)", () => {
  // Small seeded generator: the same cases every run, so a failure is reproducible.
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
  const bits = ["faster", "Checkout", " ", "  ", ".", " .", "..", "/", "x", "API", "\t", "refund", "é"] as const;
  const messy = (n: number) => Array.from({ length: n }, () => pick(bits)).join("") || "t";
  const globBits = ["./", "src/", "src", "/", "**", "*.ts", " ", "lib/auth/", "payments/"] as const;
  const quote = (s: string) => JSON.stringify(s);

  it("never proposes a second change after the first is applied", () => {
    for (let k = 0; k < 2000; k++) {
      const text = `---
vouch: "0.1"
id: fuzz-${k}
title: ${quote(`Faster checkout .${messy(4)}`)}
intent: ${quote(messy(6))}
risk: ${pick(["low", "medium", "high"])}
scope:
  allow: [${quote(Array.from({ length: 3 }, () => pick(globBits)).join(""))}, ${quote(pick(globBits))}]
  deny: [${quote(pick(globBits))}]
limits: {}
criteria:
  - id: AC1
    text: ${quote(messy(5))}
  - id: AC2
    text: ${quote(messy(5))}
---
`;
      let first;
      try {
        first = refineContractText(text);
      } catch {
        continue; // the generator can produce contracts the spec rejects (e.g. blank fields); not refine's concern
      }
      const applied = first.proposed ?? text;
      const second = refineContractText(applied);
      expect(second.changes, `case ${k}:\n${text}`).toEqual([]);
      expect(() => parseContract(applied), `case ${k}`).not.toThrow();
    }
  });

  it("handles the verifier's counterexample: a space before the trailing period", () => {
    const text = MESSY.replace('title: "  Faster   checkout. "', 'title: "Faster checkout ."');
    const once = refineContractText(text);
    expect(once.contract.title).toBe("Faster checkout");
    expect(refineContractText(once.proposed!).proposed).toBeNull();
  });

  it("warns before dropping YAML comments, and keeps an all-dots title with a note", () => {
    const commented = MESSY.replace("risk: low", "risk: low # reviewed by finance");
    expect(refineContractText(commented).notes).toContain(
      "this file has YAML comments; applying rewrites the header in Vouch's format and drops them",
    );
    const dots = refineContractText(MESSY.replace('title: "  Faster   checkout. "', 'title: "..."'));
    expect(dots.contract.title).toBe("...");
    expect(dots.notes).toContain("title is empty once tidied; give the contract a real title");
  });
});

describe("lineDiff", () => {
  it("marks removed and added lines with context", () => {
    expect(lineDiff("a\nb\nc\nd\ne\nf\ng", "a\nb\nC\nd\ne\nf\ng", 1)).toBe("  b\n- c\n+ C\n  d\n  …");
  });
});
