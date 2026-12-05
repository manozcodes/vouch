import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, decideOutcome, estimateRunTokens, parsePolicy, PolicyParseError, reviewersFor, type OutcomeInput } from "./policy.ts";

const clean: OutcomeInput = {
  verdict: "pass",
  riskTier: "low",
  changedFiles: ["src/cart/total.ts", "test/cart/total.test.ts"],
  dependencyFiles: [],
  removedExports: [],
  maxDependents: 2,
  contractStatus: "base",
  testRun: { failed: 0 },
  policy: DEFAULT_POLICY,
  source: "defaults",
};

describe("merge policy file", () => {
  it("defaults to shadow mode with no extra rules", () => {
    expect(DEFAULT_POLICY).toEqual({
      policy: 1,
      mode: "shadow",
      verification: { low: [], medium: [], high: ["security", "side-effects", "test-strength"], largeDiffKb: 100, council: { seats: 3, models: [] } },
      checks: {},
      mutation: { maxMutants: 20, timeBudgetSec: 300 },
      budget: { maxTokens: 300_000, triageModel: "claude-haiku-5-5" },
      needsPerson: { paths: [], blastRadius: 10 },
      run: { agent: "claude-code", timeoutSec: 1800, maxFixRounds: 3 },
      override: [],
    });
    expect(parsePolicy("policy: 1\nmode: live\n").mode).toBe("live");
  });

  it("takes the agent `vouch run` hands work to, and needs a command for agent: command", () => {
    expect(parsePolicy("policy: 1\nrun:\n  agent: codex\n  maxFixRounds: 1\n").run).toEqual({ agent: "codex", timeoutSec: 1800, maxFixRounds: 1 });
    expect(parsePolicy("policy: 1\nrun:\n  agent: command\n  command: ./agent.sh\n").run.command).toBe("./agent.sh");
    expect(() => parsePolicy("policy: 1\nrun:\n  agent: command\n")).toThrow(/needs a command/);
    expect(() => parsePolicy("policy: 1\nrun:\n  agent: devin\n")).toThrow(PolicyParseError);
  });

  it("rejects unknown keys, unknown rules and overrides without a reason", () => {
    expect(() => parsePolicy("policy: 1\nautoMerge: always\n")).toThrow(PolicyParseError);
    expect(() => parsePolicy("policy: 1\noverride:\n  - rule: everything\n    reason: because we said so\n")).toThrow(/rule/);
    expect(() => parsePolicy("policy: 1\noverride:\n  - rule: ci\n    reason: ok\n")).toThrow(/say why/);
    expect(() => parsePolicy("policy: 2\n")).toThrow(/policy/);
    expect(() => parsePolicy("policy: [1\n")).toThrow(/not valid YAML/);
  });
});

describe("decideOutcome", () => {
  it("allows auto only for a proven, low-risk change with CI results and no rule hit", () => {
    expect(decideOutcome(clean)).toMatchObject({ decision: "auto", reasons: [], mode: "shadow", source: "defaults" });
  });

  it("never allows auto when specialist reviews were reused from an earlier run", () => {
    expect(decideOutcome({ ...clean, reusedReviews: ["side-effects"] })).toMatchObject({
      decision: "sample",
      reasons: ["side-effects review(s) reused from an earlier run (--recheck); auto needs a full run"],
    });
  });

  it("samples medium risk, missing CI results, or a contract that asks for it", () => {
    expect(decideOutcome({ ...clean, riskTier: "medium" })).toMatchObject({ decision: "sample", reasons: ["medium risk"] });
    const { testRun: _t, ...noResults } = clean;
    expect(decideOutcome(noResults).reasons[0]).toMatch(/no CI test results/);
    expect(decideOutcome({ ...clean, contractReview: "sample" }).decision).toBe("sample");
  });

  it("needs a person for a non-pass verdict, high risk, or an unapproved contract", () => {
    expect(decideOutcome({ ...clean, verdict: "attention" }).reasons).toContain("verdict is attention");
    expect(decideOutcome({ ...clean, riskTier: "high" }).decision).toBe("needs-you");
    expect(decideOutcome({ ...clean, contractStatus: "new" }).decision).toBe("needs-you");
    expect(decideOutcome({ ...clean, contractStatus: "changed" }).decision).toBe("needs-you");
    expect(decideOutcome({ ...clean, contractReview: "always" }).decision).toBe("needs-you");
  });

  it("needs a person when a built-in rule fires", () => {
    const hit = (files: string[]) => decideOutcome({ ...clean, changedFiles: files }).reasons;
    expect(hit(["db/migrations/0042_add_refunds.sql"])[0]).toMatch(/^migrations: /);
    expect(hit(["src/auth/session.ts"])[0]).toMatch(/^auth: /);
    expect(hit(["apps/api/src/billing/charge.ts"])[0]).toMatch(/^payments: /);
    expect(hit([".env.production"])[0]).toMatch(/^secrets: /);
    expect(hit([".github/workflows/ci.yml"])[0]).toMatch(/^ci: /);
    expect(hit([".vouch/policy.yml"])[0]).toMatch(/^vouch-config: /);
    expect(hit(["src/author/profile.ts"])).toEqual([]); // "author" is not auth
    expect(decideOutcome({ ...clean, dependencyFiles: ["package.json"] }).reasons).toEqual(["dependencies: package.json"]);
    expect(decideOutcome({ ...clean, removedExports: ["src/a.ts: total"] }).reasons).toEqual(["removed-exports: src/a.ts: total"]);
    expect(decideOutcome({ ...clean, maxDependents: 11 }).reasons[0]).toMatch(/blast-radius: .*11 other files \(limit 10\)/);
  });

  it("lets a team add paths and raise or lower the blast-radius limit", () => {
    const policy = parsePolicy("policy: 1\nneedsPerson:\n  paths: [src/pricing/**]\n  blastRadius: 50\n");
    expect(decideOutcome({ ...clean, policy, changedFiles: ["src/pricing/tax.ts"] }).reasons[0]).toMatch(/team rule/);
    expect(decideOutcome({ ...clean, policy, maxDependents: 40 }).decision).toBe("auto");
  });

  it("turns a built-in rule off only through an override, and reports it", () => {
    const policy = parsePolicy("policy: 1\noverride:\n  - rule: dependencies\n    reason: Renovate PRs run the full test suite\n");
    const o = decideOutcome({ ...clean, policy, dependencyFiles: ["pnpm-lock.yaml"] });
    expect(o.decision).toBe("auto");
    expect(o.overrides).toEqual([{ rule: "dependencies", reason: "Renovate PRs run the full test suite" }]);
  });
});

describe("how much checking a change gets", () => {
  it("scales the reviewers with the contract's risk, and treats a large diff as high risk", () => {
    expect(reviewersFor(DEFAULT_POLICY, "low", 5)).toEqual({ depth: "low", roles: [], reason: "contract risk is low", council: { seats: 3, models: [] } });
    expect(reviewersFor(DEFAULT_POLICY, "medium", 5).roles).toEqual([]);
    expect(reviewersFor(DEFAULT_POLICY, "high", 5)).toMatchObject({ depth: "high", roles: ["security", "side-effects", "test-strength"], reason: "contract risk is high" });
    expect(reviewersFor(DEFAULT_POLICY, "low", 140)).toMatchObject({
      depth: "high",
      roles: ["security", "side-effects", "test-strength"],
      reason: "diff is 140 KB, over the 100 KB large-change limit",
    });
  });

  it("is set per team in policy.yml, with unknown reviewers rejected", () => {
    const p = parsePolicy("policy: 1\nverification:\n  medium: [security]\n  largeDiffKb: 20\n");
    expect(reviewersFor(p, "medium", 5).roles).toEqual(["security"]);
    expect(reviewersFor(p, "low", 21).depth).toBe("high");
    expect(() => parsePolicy("policy: 1\nverification:\n  high: [vibes]\n")).toThrow(PolicyParseError);
    expect(() => parsePolicy("policy: 1\nverification:\n  extra: []\n")).toThrow(PolicyParseError);
    expect(parsePolicy("policy: 1\nverification:\n  council:\n    seats: 2\n    models: [claude-opus-5-5, claude-sonnet-5-5]\n").verification.council).toEqual({
      seats: 2,
      models: ["claude-opus-5-5", "claude-sonnet-5-5"],
    });
    expect(() => parsePolicy("policy: 1\nverification:\n  council:\n    seats: 9\n")).toThrow(PolicyParseError);
  });
});

describe("the cost budget", () => {
  it("estimates a run from the prompt size and the number of calls, before any call", () => {
    expect(estimateRunTokens({ promptChars: 35_000, calls: 1 })).toBe(10_000 + 1_500 + 2_500);
    expect(estimateRunTokens({ promptChars: 35_000, calls: 6 })).toBe(6 * 14_000);
  });

  it("is set per repo, and over it a change needs a person", () => {
    expect(parsePolicy("policy: 1\nbudget:\n  maxTokens: 50000\n").budget).toEqual({ maxTokens: 50_000, triageModel: "claude-haiku-5-5" });
    expect(() => parsePolicy("policy: 1\nbudget:\n  maxTokens: 0\n")).toThrow(PolicyParseError);
    const o = decideOutcome({ ...clean, overBudget: { estimatedTokens: 412_000, maxTokens: 300_000 } });
    expect(o.decision).toBe("needs-you");
    expect(o.reasons).toEqual(["over the cost budget (about 412k tokens estimated, limit 300k): only a cheap triage check ran, so this isn't fully verified"]);
  });
});
