import { z } from "zod";
import { RiskTier, SPEC_VERSION } from "./contract.ts";
import { OutcomeResult } from "./policy.ts";
import { ReviewerRole } from "./roles.ts";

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

/**
 * Which version of the contract the change was judged against. A change must not be able to
 * rewrite the rules it is judged by, so the target branch's version wins when it exists.
 * - base:    the contract on the target branch, unchanged by this change
 * - changed: this change also edits the contract; judged against the target branch's version
 * - new:     the contract only exists in this change; nobody has reviewed it yet
 */
export const ContractCheck = z.object({
  status: z.enum(["base", "changed", "new"]),
  /** The target branch (e.g. origin/main) the trusted version came from. */
  ref: z.string().optional(),
  /** What this change edits in the contract (status "changed"). */
  edits: z.array(z.string()).default([]),
});
export type ContractCheck = z.infer<typeof ContractCheck>;

/** A test drafted for a criterion the change didn't prove. Never counts as evidence until it runs. */
export const SuggestedTest = z.object({
  criterionIds: z.array(z.string()),
  path: z.string(),
  code: z.string(),
  note: z.string(),
});
export type SuggestedTest = z.infer<typeof SuggestedTest>;

export const SpecialistReview = z.object({
  role: ReviewerRole,
  model: z.string(),
  /** Ids: X1… security, E1… side effects, W1… test strength. */
  findings: z.array(z.object({ id: z.string(), severity: z.enum(["blocking", "note"]), text: z.string() })),
  /** Side effects only: the risk call this review made (the strictest seat's). */
  tier: RiskTier.optional(),
  /**
   * Carried over from an earlier run of this contract (vouch verify --recheck) instead of run
   * again. Only reviews that found nothing blocking are ever reused.
   */
  reused: z.boolean().optional(),
  /** Side effects only: each independent seat's risk call, in seat order. The strictest wins. */
  votes: z.array(z.object({ seat: z.number().int().positive(), model: z.string(), tier: RiskTier })).optional(),
});
export type SpecialistReview = z.infer<typeof SpecialistReview>;

export const Verdict = z.enum(["pass", "attention", "fail"]);
export type Verdict = z.infer<typeof Verdict>;

/** Proof Packet: the evidence a human needs to own a change, with the decision readable in 30 seconds. */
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
  /** Which contract version the change was judged against (see ContractCheck). */
  contractCheck: ContractCheck.optional(),
  /** CI test results the packet took into account (vouch verify --test-results). */
  testRun: z.object({ passed: z.number(), failed: z.number(), skipped: z.number(), failing: z.array(z.string()) }).optional(),
  manualChecks: z.array(z.object({ criterionId: z.string(), steps: z.string() })).optional(),
  /**
   * Does the change do what the person actually asked (the contract's verbatim request), not only
   * what the criteria paraphrase? "no-request" when the contract has none.
   */
  intentMatch: z.object({ status: z.enum(["matches", "partial", "diverges", "no-request"]), note: z.string() }).optional(),
  /** Per-lane results when the contract splits the work into lanes (see checkLanes). */
  lanes: z
    .object({
      lanes: z.array(z.object({ id: z.string(), files: z.array(z.string()), criteria: z.array(z.object({ id: z.string(), status: z.string() })) })),
      unlaned: z.array(z.string()),
      shared: z.array(z.object({ file: z.string(), lanes: z.array(z.string()) })),
    })
    .optional(),
  /** Named checks Vouch ran (--run): their exit, time and the end of their output. */
  commands: z
    .array(
      z.object({
        name: z.string(),
        run: z.string(),
        ok: z.boolean(),
        exitCode: z.number().int().nullable(),
        timedOut: z.boolean(),
        durationMs: z.number().int().nonnegative(),
        outputTail: z.string(),
      }),
    )
    .optional(),
  /** Deliberate bugs in the changed lines, and which ones the tests caught (--run). */
  mutation: z
    .object({
      baseline: z.enum(["passed", "failed", "skipped"]),
      reason: z.string().optional(),
      total: z.number().int().nonnegative(),
      killed: z.number().int().nonnegative(),
      survived: z.array(z.object({ file: z.string(), line: z.number().int().positive(), from: z.string(), to: z.string() })),
      notRun: z.number().int().nonnegative(),
    })
    .optional(),
  /** The cost guard: the run's estimate, the limit, and whether it fell back to a triage check. */
  budget: z
    .object({ estimatedTokens: z.number().int().nonnegative(), maxTokens: z.number().int().positive(), overBudget: z.boolean(), triageModel: z.string().optional() })
    .optional(),
  /** How much checking this change got, and why (see reviewersFor). */
  checks: z.object({ depth: RiskTier, roles: z.array(ReviewerRole), reason: z.string() }).optional(),
  /** What the specialist reviewers found, one entry per reviewer that ran. */
  reviews: z.array(SpecialistReview).optional(),
  /** Model use for this packet (verifier plus any drafted tests). `usd` only when the price is known. */
  cost: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), usd: z.number().nonnegative().optional() }).optional(),
  /** What the merge policy decides for this change (auto, sample or needs-you), and why. */
  outcome: OutcomeResult.optional(),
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
  /** Edited or brand-new contracts need a person (a change can't approve its own rules). */
  contract?: { status: ContractCheck["status"]; newNeedsReview?: boolean };
  /** Deterministic findings that always need a person: skipped tests, failing test results, injection-like text. */
  flags?: string[];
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
  if (input.contract?.status === "changed") {
    raise("attention");
    reasons.push("this change also edits its own contract; judged against the target branch's version, and the edit needs review");
  }
  if (input.contract?.status === "new" && input.contract.newNeedsReview) {
    raise("attention");
    reasons.push("the contract is new in this change; a person should review it before trusting this verdict");
  }
  for (const f of input.flags ?? []) {
    raise("attention");
    reasons.push(f);
  }
  return { verdict, reasons };
}
