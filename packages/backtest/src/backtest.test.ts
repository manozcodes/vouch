import { describe, expect, it } from "vitest";
import type { ProofPacket } from "@vouchdev/spec";
import { linkedIssues, revertedCommitShas, revertedPrNumbers } from "./collect.ts";
import { auc, aucRange, renderReport, riskScore, scoreRows, sourceImbalance, type Scored } from "./score.ts";
import type { BacktestCase } from "./store.ts";

describe("linkedIssues", () => {
  it("finds closing keywords", () => {
    expect(linkedIssues("Fixes #12. Also closes #34 and resolved: #56; see #78")).toEqual([12, 34, 56]);
  });
  it("handles null body", () => {
    expect(linkedIssues(null)).toEqual([]);
  });
});

describe("revertedPrNumbers", () => {
  it("parses GitHub's revert-button body and short forms", () => {
    expect(revertedPrNumbers("acme/shop", "Reverts acme/shop#101")).toEqual([101]);
    expect(revertedPrNumbers("acme/shop", "This reverts #202 because it broke CI")).toEqual([202]);
  });
  it("parses PR URLs, 'reverting #N' and GitHub's squash revert title", () => {
    expect(revertedPrNumbers("acme/shop", "This reverts https://github.com/acme/shop/pull/407 and more")).toEqual([407]);
    expect(revertedPrNumbers("acme/shop", "fix toThrow by reverting #6710")).toEqual([6710]);
    expect(revertedPrNumbers("acme/shop", "", 'Revert "fix: re-apply conditions (#7071)"')).toEqual([7071]);
    expect(revertedPrNumbers("acme/shop", "", "feat: thing (#12)")).toEqual([]);
  });
  it("finds reverted commit SHAs", () => {
    expect(revertedCommitShas("This reverts commit 84287fc27b981723647e69c558b257bd67b9f5f6.")).toEqual([
      "84287fc27b981723647e69c558b257bd67b9f5f6",
    ]);
  });
  it("ignores other repos and plain mentions", () => {
    expect(revertedPrNumbers("acme/shop", "Reverts other/repo#5. Related to #6")).toEqual([]);
  });
});

function row(pr: number, reverted: boolean, verdict: ProofPacket["verdict"], src: BacktestCase["intentSource"] = "issue"): Scored {
  return {
    case: {
      pr,
      url: `https://github.com/acme/shop/pull/${pr}`,
      title: `PR ${pr}`,
      mergedAt: "2026-01-01T00:00:00Z",
      reverted,
      ...(reverted ? { revertedBy: pr + 1000 } : {}),
      intentSource: src,
      request: { title: "t", body: "b" },
      diffBytes: 100,
      changedFiles: 1,
    },
    packet: {
      vouch: "0.1",
      contractId: `pr-${pr}`,
      subject: { repo: "acme/shop", pr },
      generatedAt: "",
      verifier: { model: "m" },
      criteria: [{ id: "AC1", status: verdict === "pass" ? "proven" : "unproven", evidence: [], reasoning: "" }],
      scope: { checked: false, filesChanged: 1, outOfScope: [], outOfScopeSupport: [], denied: [], overFileLimit: false },
      risk: { tier: "medium", blastRadius: [], reasons: [] },
      verdict,
      verdictReasons: [],
      summary: "",
    },
  };
}

describe("scoreRows", () => {
  const rows = [
    row(1, true, "fail"),
    row(2, true, "attention"),
    row(3, true, "pass", "pr"),
    row(4, false, "attention"),
    row(5, false, "pass"),
    row(6, false, "pass"),
  ];

  it("computes flag rates and lift", () => {
    const s = scoreRows("acme/shop", rows, [{ pr: 1, ok: true, usage: { inputTokens: 10, outputTokens: 5 } }]);
    expect(s.reverted).toEqual({ n: 3, flagged: 2, failed: 1 });
    expect(s.held).toEqual({ n: 3, flagged: 1, failed: 0 });
    expect(s.lift).toBeCloseTo(2);
    expect(s.criteria).toEqual({ proven: 3, weak: 0, unproven: 3 });
    expect(s.bySource.pr.reverted).toEqual({ n: 1, flagged: 0, failed: 0 });
    expect(s.tokens).toEqual({ input: 10, output: 5 });
  });

  it("reports lift as null when no held PR is flagged", () => {
    expect(scoreRows("acme/shop", [row(1, true, "fail"), row(2, false, "pass")]).lift).toBeNull();
  });

  it("warns when reverted and held PRs drew intent from different sources", () => {
    const skewed = [row(1, true, "fail", "pr"), row(2, true, "fail", "pr"), row(3, false, "pass"), row(4, false, "attention")];
    expect(sourceImbalance(scoreRows("acme/shop", skewed))).toMatch(/0% of reverted PRs vs 100% of held/);
    const balanced = rows.filter((r) => r.case.intentSource === "issue");
    expect(sourceImbalance(scoreRows("acme/shop", balanced))).toBeNull();
  });

  it("renders a report with the headline table", () => {
    const md = renderReport(scoreRows("acme/shop", rows));
    expect(md).toContain("| Reverted later | 3 | 67% | 33% |");
    expect(md).toContain("**Lift:** 2.00×");
    expect(md).toContain("reverted by #1001");
  });
});

describe("riskScore and auc", () => {
  it("weights evidence gap, risk tier and shipped-code scope", () => {
    const p = row(1, true, "fail").packet;
    expect(riskScore(p)).toBeCloseTo(0.7 * 1 + 0.2 * 0.5);
    expect(riskScore({ ...p, criteria: [{ ...p.criteria[0]!, status: "proven" }], risk: { ...p.risk, tier: "low" } })).toBe(0);
    expect(riskScore({ ...p, scope: { ...p.scope, outOfScope: ["src/x.ts"] } })).toBeCloseTo(0.9);
  });
  it("computes AUC with ties counting half", () => {
    expect(auc([0.9, 0.5], [0.5, 0.1])).toBeCloseTo((1 + 1 + 0.5 + 1) / 4);
    expect(auc([], [1])).toBeNull();
  });
  it("puts AUC and per-PR scores in the report", () => {
    const rows = [row(1, true, "fail"), row(2, false, "pass")];
    const md = renderReport(scoreRows("acme/shop", rows));
    expect(md).toContain("**Graded score (AUC):** 1.00");
    expect(md).toMatch(/evidence gap alone 1\.00 \(95% range 1\.00–1\.00\) · risk tier alone 0\.50/);
    expect(md).toContain("| fail | 0.80 | medium |");
  });
});

describe("aucRange", () => {
  it("is deterministic, contains the point estimate, and narrows with more data", () => {
    const pos = [0.9, 0.8, 0.7, 0.4];
    const neg = [0.6, 0.5, 0.3, 0.2];
    const r = aucRange(pos, neg)!;
    expect(aucRange(pos, neg)).toEqual(r);
    expect(r[0]).toBeLessThanOrEqual(auc(pos, neg)!);
    expect(r[1]).toBeGreaterThanOrEqual(auc(pos, neg)!);
    const big = aucRange([...pos, ...pos, ...pos, ...pos], [...neg, ...neg, ...neg, ...neg])!;
    expect(big[1] - big[0]).toBeLessThan(r[1] - r[0]);
    expect(aucRange([], neg)).toBeNull();
  });
});
