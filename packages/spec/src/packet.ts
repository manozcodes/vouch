import { z } from "zod";
import { RiskTier, SPEC_VERSION } from "./contract.ts";

/**
 * proven   – a test in or touched by the change directly exercises the criterion
 * weak     – some evidence (related test, partial coverage) but not conclusive
 * unproven – nothing in the change demonstrates the criterion holds
 */
export const CriterionStatus = z.enum(["proven", "weak", "unproven"]);
export type CriterionStatus = z.infer<typeof CriterionStatus>;

export const Evidence = z.object({
  file: z.string(),
  /** Test name / describe block, when the evidence is a test. */
  test: z.string().optional(),
  note: z.string(),
});

export const CriterionResult = z.object({
  id: z.string(),
  status: CriterionStatus,
  evidence: z.array(Evidence),
  reasoning: z.string(),
});
export type CriterionResult = z.infer<typeof CriterionResult>;

export const ScopeResult = z.object({
  /** false when the contract declared no scope. */
  checked: z.boolean(),
  filesChanged: z.number().int().nonnegative(),
  /** Shipped-code files outside the declared scope. These raise the verdict. */
  outOfScope: z.array(z.string()),
  /** Tests, fixtures, examples or docs outside the declared scope. Reported only. */
  outOfScopeSupport: z.array(z.string()).default([]),
  denied: z.array(z.string()),
  overFileLimit: z.boolean(),
});
export type ScopeResult = z.infer<typeof ScopeResult>;

export const RiskResult = z.object({
  tier: RiskTier,
  blastRadius: z.array(z.string()),
  reasons: z.array(z.string()),
  /** Computed, not model-written: changed code and how many other files reference it. */
  dependents: z.array(z.object({ name: z.string(), file: z.string(), count: z.number().int().nonnegative() })).optional(),
  /** Computed side-effect signals (packaging, removed exports, changed defaults, sensitive paths). */
  signals: z.array(z.string()).optional(),
});
export type RiskResult = z.infer<typeof RiskResult>;

/** A test drafted for a criterion the change didn't prove. Never counts as evidence until it runs. */
export const SuggestedTest = z.object({
  criterionIds: z.array(z.string()),
  path: z.string(),
  code: z.string(),
  note: z.string(),
});
export type SuggestedTest = z.infer<typeof SuggestedTest>;

export const Verdict = z.enum(["pass", "attention", "fail"]);
export type Verdict = z.infer<typeof Verdict>;

/** Proof Packet: the evidence a human needs to own a change in ~60 seconds. */
export const ProofPacket = z.object({
  vouch: z.literal(SPEC_VERSION),
  contractId: z.string(),
  subject: z.object({
    repo: z.string(),
    pr: z.number().int().optional(),
    headSha: z.string().optional(),
  }),
  generatedAt: z.string(),
  verifier: z.object({ model: z.string() }),
  criteria: z.array(CriterionResult),
  scope: ScopeResult,
  risk: RiskResult,
  verdict: Verdict,
  verdictReasons: z.array(z.string()),
  summary: z.string(),
  /** Drafted tests for unproven or weak criteria (vouch verify --suggest-tests). */
  suggestedTests: z.array(SuggestedTest).optional(),
  manualChecks: z.array(z.object({ criterionId: z.string(), steps: z.string() })).optional(),
});
export type ProofPacket = z.infer<typeof ProofPacket>;

/**
 * Deterministic verdict policy. Kept out of the LLM on purpose: the model
 * gathers evidence, the rule decides — so the gate is auditable and stable.
 *
 * fail      – unproven criterion on a high-risk change, or a denied path touched
 * attention – any unproven/weak criterion, out-of-scope edit, file-limit breach, or high risk
 * pass      – everything proven, in scope, not high risk
 */
export function computeVerdict(input: {
  criteria: Pick<CriterionResult, "id" | "status">[];
  scope: ScopeResult;
  risk: Pick<RiskResult, "tier">;
}): { verdict: Verdict; reasons: string[] } {
  const { criteria, scope, risk } = input;
  const unproven = criteria.filter((c) => c.status === "unproven").map((c) => c.id);
  const weak = criteria.filter((c) => c.status === "weak").map((c) => c.id);
  const reasons: string[] = [];
  let verdict: Verdict = "pass";
  const raise = (v: Verdict) => {
    if (v === "fail" || (v === "attention" && verdict === "pass")) verdict = v;
  };

  if (scope.denied.length) {
    raise("fail");
    reasons.push(`touched denied paths: ${scope.denied.join(", ")}`);
  }
  if (unproven.length) {
    raise(risk.tier === "high" ? "fail" : "attention");
    reasons.push(`unproven criteria: ${unproven.join(", ")}`);
  }
  if (weak.length) {
    raise("attention");
    reasons.push(`weakly proven criteria: ${weak.join(", ")}`);
  }
  if (scope.outOfScope.length) {
    raise("attention");
    reasons.push(`${scope.outOfScope.length} file(s) outside declared scope`);
  }
  if (scope.overFileLimit) {
    raise("attention");
    reasons.push(`changed ${scope.filesChanged} files, over the contract limit`);
  }
  if (risk.tier === "high") {
    raise("attention");
    reasons.push("high-risk change");
  }
  return { verdict, reasons };
}
