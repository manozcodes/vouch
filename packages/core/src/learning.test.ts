import { parseContract } from "@vouchdev/spec";
import { describe, expect, it } from "vitest";
import { contractEdits, detectProfile, findingById, parseLearned, renderLearned, repoGuidance, signalProvenance, testNamingStyle, type Signal } from "./index.ts";

const contract = (risk: string, criteria: string[], allow: string[]) =>
  parseContract(
    `---\nvouch: "0.1"\nid: x\ntitle: T\nintent: I\nrisk: ${risk}\nscope:\n  allow: [${allow.map((g) => JSON.stringify(g)).join(", ")}]\n  deny: []\nlimits: {}\ncriteria:\n${criteria.map((t, i) => `  - id: AC${i + 1}\n    text: ${JSON.stringify(t)}`).join("\n")}\n---\n`,
  );

describe("contractEdits", () => {
  it("summarises what a person changed in a draft", () => {
    expect(contractEdits(contract("low", ["A works.", "B works."], ["src/**"]), contract("high", ["A works fully.", "B works.", "C works."], ["src/api/**"]))).toEqual([
      "risk: low → high",
      'reworded AC1: "A works." → "A works fully."',
      'added criterion AC3: "C works."',
      'scope.allow added "src/api/**"',
      'scope.allow removed "src/**"',
    ]);
    expect(contractEdits(contract("low", ["A."], []), contract("low", ["A."], []))).toEqual([]);
  });
});

describe("learned.md", () => {
  it("round-trips conventions and the signal count, and tolerates hand edits", () => {
    const md = renderLearned([{ rule: "Write criteria as Given/When/Then", appliesTo: "contracts", evidence: "3 edits" }], 7);
    expect(parseLearned(md)).toEqual({ signalsSeen: 7, conventions: [{ rule: "Write criteria as Given/When/Then", appliesTo: "contracts", evidence: "3 edits" }] });
    const edited = `${md}- **[all]** Never touch vendor/\n`;
    expect(parseLearned(edited).conventions.at(-1)).toEqual({ rule: "Never touch vendor/", appliesTo: "all", evidence: "added by hand" });
  });

  it("gives each step only its own conventions, plus the stack", () => {
    const learned = renderLearned(
      [
        { rule: "Given/When/Then criteria", appliesTo: "contracts", evidence: "e" },
        { rule: "Ignore rollback plans", appliesTo: "verification", evidence: "e" },
        { rule: "Use pytest fixtures", appliesTo: "tests", evidence: "e" },
        { rule: "Never edit vendor/", appliesTo: "all", evidence: "e" },
      ],
      4,
    );
    const g = repoGuidance("# P\n\n**Languages:** Python\n", learned, "verification");
    expect(g).toContain("**Languages:** Python");
    expect(g).toContain("- Ignore rollback plans");
    expect(g).toContain("- Never edit vendor/");
    expect(g).not.toContain("Given/When/Then");
    expect(repoGuidance(undefined, undefined, "tests")).toBe("");
  });
});

describe("profile", () => {
  it("detects languages, frameworks from manifests, test layout and CI", () => {
    const files = ["app/main.py", "app/models.py", "app/api.py", "tests/test_api.py", "tests/test_models.py", "pyproject.toml", ".github/workflows/ci.yml", "web/package.json", "web/src/App.tsx", "web/src/App.test.tsx", "web/src/main.tsx"];
    const manifests: Record<string, string> = {
      "pyproject.toml": 'dependencies = ["django>=5", "pytest"]\n',
      "web/package.json": '{ "description": "next generation ui", "dependencies": { "react": "19" } }',
    };
    const p = detectProfile(files, (f) => manifests[f] ?? "");
    expect(p.languages.map((l) => l.id)).toEqual(["python", "javascript"]);
    expect(p.frameworks).toEqual(["Django", "React", "pytest"]); // "next" in a description is not Next.js
    expect(p.testLocations[0]).toBe("tests/ (2)");
    expect(p.testNaming).toEqual(["test_*.py (2)", "*.test.tsx (1)"]);
    expect(p.ci).toEqual(["GitHub Actions"]);
  });

  it("names test styles across languages", () => {
    expect(["a.test.ts", "order_test.go", "order_spec.rb", "OrderTest.java", "OrderTests.cs", "test_api.py", "main.go"].map(testNamingStyle)).toEqual([
      "*.test.ts", "*_test.go", "*_spec.rb", "*Test.java", "*Tests.cs", "test_*.py", undefined,
    ]);
  });
});

describe("findingById", () => {
  it("resolves criterion, risk, signal and drafted-test ids", () => {
    const packet = {
      criteria: [{ id: "AC1", status: "weak", reasoning: "loose", evidence: [] }],
      risk: { tier: "high", blastRadius: [], reasons: ["money", "migrations"], signals: ["pkg.json changed"] },
      suggestedTests: [{ criterionIds: ["AC1"], path: "t/a.test.ts", code: "", note: "" }],
    } as never;
    expect(findingById(packet, "ac1")).toEqual({ kind: "criterion", text: "AC1 (weak): loose" });
    expect(findingById(packet, "R2")).toEqual({ kind: "risk", text: "migrations" });
    expect(findingById(packet, "S1")).toEqual({ kind: "signal", text: "pkg.json changed" });
    expect(findingById(packet, "T1")).toEqual({ kind: "test", text: "t/a.test.ts" });
    expect(findingById(packet, "R3")).toBeUndefined();
    expect(findingById(packet, "X1")).toBeUndefined();
  });
});

describe("signal provenance (loophole 12)", () => {
  const sig = (by: string, i: number): Signal => ({ key: `k${i}`, type: "feedback", at: "", contract: "c", finding: "R1", kind: "risk", text: "t", verdict: "dismiss", by });
  it("shows whose evidence a proposal rests on, and warns when one person dominates", () => {
    const stuffed = [...Array.from({ length: 6 }, (_, i) => sig("mallory", i)), sig("alice", 9)];
    expect(signalProvenance(stuffed)).toEqual({
      counts: [["mallory", 6], ["alice", 1]],
      warning: "6 of 7 new signals come from mallory; make sure they reflect the team, not one person (or one edited file)",
    });
    expect(signalProvenance([sig("a", 1), sig("b", 2), sig("c", 3), sig("a", 4), sig("b", 5)]).warning).toBeUndefined();
    expect(signalProvenance([sig("a", 1)]).warning).toBeUndefined(); // too few to judge
  });
});
