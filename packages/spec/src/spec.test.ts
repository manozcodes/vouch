import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  checkScope,
  computeVerdict,
  ContractParseError,
  parseContract,
  serializeContract,
  isSafeContractId,
  isSupportFile,
  unmatchedScopeGlobs,
  type IntentContract,
  type ScopeResult,
} from "./index.ts";

const example = readFileSync(new URL("../../../examples/intents/142-refund-flow.md", import.meta.url), "utf8");

describe("Intent Contract", () => {
  it("parses the example contract", () => {
    const c = parseContract(example);
    expect(c.id).toBe("142-refund-flow");
    expect(c.risk).toBe("high");
    expect(c.criteria.map((x) => x.id)).toEqual(["AC1", "AC2", "AC3"]);
    expect(c.scope.allow).toContain("src/billing/**");
    expect(c.context).toMatch(/^## Context/);
  });

  it("round-trips through serialize → parse", () => {
    const c = parseContract(example);
    expect(parseContract(serializeContract(c))).toEqual(c);
  });

  it("rejects missing frontmatter", () => {
    expect(() => parseContract("# just markdown")).toThrow(ContractParseError);
  });

  it("reports schema issues with field paths", () => {
    const bad = example.replace("risk: high", "risk: extreme");
    expect(() => parseContract(bad)).toThrow(/risk/);
  });

  it("rejects duplicate criterion ids", () => {
    const bad = example.replace("id: AC2", "id: AC1");
    expect(() => parseContract(bad)).toThrow(/Duplicate criterion ids: AC1/);
  });
});

describe("checkScope", () => {
  const contract: Pick<IntentContract, "scope" | "limits"> = {
    scope: { allow: ["src/billing/**", "test/billing/**"], deny: ["src/billing/secrets.ts"] },
    limits: { maxFilesChanged: 3 },
  };

  it("flags out-of-scope and denied files", () => {
    const r = checkScope(contract, ["src/billing/refund.ts", "src/auth/login.ts", "src/billing/secrets.ts"]);
    expect(r.checked).toBe(true);
    expect(r.outOfScope).toEqual(["src/auth/login.ts"]);
    expect(r.denied).toEqual(["src/billing/secrets.ts"]);
    expect(r.overFileLimit).toBe(false);
  });

  it("lists out-of-scope tests, fixtures, examples and docs without counting them", () => {
    const r = checkScope(contract, [
      "src/billing/refund.ts",
      "test/e2e/refund.test.ts",
      "examples/mocks/src/main.js",
      "packages/x/test/fixtures/a.ts",
      "docs/guide/refunds.md",
    ]);
    expect(r.outOfScope).toEqual([]);
    expect(r.outOfScopeSupport).toEqual([
      "test/e2e/refund.test.ts",
      "examples/mocks/src/main.js",
      "packages/x/test/fixtures/a.ts",
      "docs/guide/refunds.md",
    ]);
  });

  it("flags file-limit breaches", () => {
    const files = ["a", "b", "c", "d"].map((n) => `src/billing/${n}.ts`);
    expect(checkScope(contract, files).overFileLimit).toBe(true);
  });

  it("skips the check when no scope is declared", () => {
    const r = checkScope({ scope: { allow: [], deny: [] }, limits: {} }, ["anything.ts"]);
    expect(r).toEqual({ checked: false, filesChanged: 1, outOfScope: [], outOfScopeSupport: [], denied: [], overFileLimit: false });
  });
});

describe("computeVerdict", () => {
  const cleanScope: ScopeResult = { checked: true, filesChanged: 2, outOfScope: [], outOfScopeSupport: [], denied: [], overFileLimit: false };
  const proven = [{ id: "AC1", status: "proven" as const }];

  it("passes when everything is proven, in scope, and not high risk", () => {
    expect(computeVerdict({ criteria: proven, scope: cleanScope, risk: { tier: "medium" } })).toEqual({
      verdict: "pass",
      reasons: [],
    });
  });

  it("needs attention for unproven criteria on non-high-risk changes", () => {
    const r = computeVerdict({
      criteria: [...proven, { id: "AC2", status: "unproven" }],
      scope: cleanScope,
      risk: { tier: "low" },
    });
    expect(r.verdict).toBe("attention");
    expect(r.reasons).toContain("unproven criteria: AC2");
  });

  it("fails unproven criteria on high-risk changes", () => {
    const r = computeVerdict({ criteria: [{ id: "AC1", status: "unproven" }], scope: cleanScope, risk: { tier: "high" } });
    expect(r.verdict).toBe("fail");
  });

  it("fails when a denied path is touched, even if all criteria are proven", () => {
    const r = computeVerdict({ criteria: proven, scope: { ...cleanScope, denied: ["x"] }, risk: { tier: "low" } });
    expect(r.verdict).toBe("fail");
  });

  it("never downgrades a fail back to attention", () => {
    const r = computeVerdict({
      criteria: [{ id: "AC1", status: "weak" }],
      scope: { ...cleanScope, denied: ["x"], outOfScope: ["y"] },
      risk: { tier: "high" },
    });
    expect(r.verdict).toBe("fail");
    expect(r.reasons).toHaveLength(4);
  });
});

describe("unmatchedScopeGlobs", () => {
  it("lists allow and deny globs that match no file, and nothing else", () => {
    const contract = { scope: { allow: ["src/billing/**", "test/e2e/**"], deny: ["src/secrets.ts", "infra/**"] } };
    const files = ["src/billing/refund.ts", "src/secrets.ts", ".github/workflows/ci.yml"];
    expect(unmatchedScopeGlobs(contract, files)).toEqual([
      { list: "allow", glob: "test/e2e/**" },
      { list: "deny", glob: "infra/**" },
    ]);
    expect(unmatchedScopeGlobs({ scope: { allow: [".github/**"], deny: [] } }, files)).toEqual([]);
  });
});

describe("contract ids", () => {
  it("must be one safe path segment", () => {
    for (const id of ["142-refund-flow", "refine", "v1.2_fix", "A1"]) expect(isSafeContractId(id), id).toBe(true);
    for (const id of ["../x", "a/b", "..", "-x", ".hidden", "a..b", "", "x".repeat(101)]) expect(isSafeContractId(id), id).toBe(false);
    expect(() => parseContract(example.replace(/^id: .*$/m, "id: ../../etc/passwd"))).toThrow(ContractParseError);
  });
});

describe("test and support paths (loophole 9)", () => {
  it("don't exempt shipped code just because of a folder name", () => {
    for (const p of ["packages/spec/src/contract.ts", "src/payments/integration/stripe.ts", "src/payments/examples/charge.ts", "lib/docs/render.ts", "pkg/tests/src/helper.ts"]) {
      expect(isSupportFile(p), p).toBe(false);
    }
  });
  it("still recognise real tests, fixtures and top-level docs", () => {
    for (const p of [
      "test/e2e/refund.test.ts",
      "tests/integration/test_api.py",
      "tests/helpers.py",
      "spec/models/order_spec.rb",
      "src/test/java/OrderTest.java",
      "packages/core/src/__tests__/x.ts",
      "src/fixtures/order.json",
      "docs/guide/refunds.md",
      "examples/basic/app.ts",
      "packages/x/README.md",
      "Acme.Tests/OrderTests.cs",
    ]) {
      expect(isSupportFile(p), p).toBe(true);
    }
  });
});
