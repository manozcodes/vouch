import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ContractCheck, Verdict } from "./packet.ts";
import { ReviewerRole } from "./roles.ts";
import type { RiskTier } from "./contract.ts";

/**
 * Merge policy: what a verified change is allowed to do next.
 * - auto      – may merge without a person (the team's auto-merge does it; Vouch never merges)
 * - sample    – may merge; a person samples it afterwards
 * - needs-you – a person must approve before it merges
 *
 * Stored as `.vouch/policy.yml` and always read from the target branch, so a change can't
 * loosen the policy that judges it. Contracts can only make it stricter (`review:`).
 */
export const POLICY_VERSION = 1;

export const Outcome = z.enum(["auto", "sample", "needs-you"]);
export type Outcome = z.infer<typeof Outcome>;

/** shadow: report what the policy would decide, never gate on it. live: the check gates on it. */
export const PolicyMode = z.enum(["shadow", "live"]);
export type PolicyMode = z.infer<typeof PolicyMode>;

/** Built-in "always needs a person" rules. Teams add paths; removing a rule needs an override with a reason. */
export const RuleName = z.enum([
  "migrations",
  "auth",
  "payments",
  "secrets",
  "ci",
  "dependencies",
  "vouch-config",
  "removed-exports",
  "blast-radius",
]);
export type RuleName = z.infer<typeof RuleName>;

/** Path rules. `dependencies`, `removed-exports` and `blast-radius` come from computed impact instead. */
export const RULE_PATHS: Partial<Record<RuleName, string[]>> = {
  migrations: ["**/migrations/**", "**/migration/**", "**/db/migrate/**", "**/alembic/**", "**/*.sql", "**/schema.prisma"],
  auth: ["**/auth/**", "**/authn/**", "**/authz/**", "**/authentication/**", "**/authorization/**", "**/oauth/**", "**/permissions/**"],
  payments: ["**/payment/**", "**/payments/**", "**/billing/**", "**/checkout/**", "**/stripe/**", "**/invoices/**"],
  secrets: ["**/.env", "**/.env.*", "**/secrets/**", "**/*.pem", "**/*.key", "**/credentials*"],
  ci: [".github/**", ".gitlab-ci.yml", ".circleci/**", ".buildkite/**", "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml"],
  "vouch-config": [".vouch/**"],
};

export const MergePolicy = z
  .object({
    policy: z.literal(POLICY_VERSION),
    mode: PolicyMode.default("shadow"),
    needsPerson: z
      .object({
        /** Extra globs that always need a person, on top of the built-in rules. */
        paths: z.array(z.string()).default([]),
        /** Changed code referenced by more than this many other files needs a person. */
        blastRadius: z.number().int().nonnegative().default(10),
      })
      .prefault({}),
    /**
     * How much checking a change gets, by risk. Every change gets the verifier; these are the
     * specialist reviewers added on top. A change over `largeDiffKb` is checked as high risk.
     */
    verification: z
      .object({
        low: z.array(ReviewerRole).default([]),
        medium: z.array(ReviewerRole).default([]),
        high: z.array(ReviewerRole).default(["security", "side-effects", "test-strength"]),
        largeDiffKb: z.number().positive().default(100),
        /**
         * The side-effects reviewer's risk call, made by several independent seats that never
         * see each other's answer; the strictest call wins. One reviewer's risk call varies from
         * run to run; independent seats make the decision steadier. `models` cycles across seats
         * (e.g. different model families); empty means the default model for every seat.
         */
        council: z
          .object({ seats: z.number().int().min(1).max(5).default(3), models: z.array(z.string().min(1)).default([]) })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /**
     * Cost guard for one verification run. Vouch estimates the run's tokens (input and output, all
     * calls) before calling any model. Over the limit, it runs one cheap triage check with
     * `triageModel` instead of the full checks, and the result needs a person: it isn't fully
     * verified. Raise the limit for big changes you want checked in full.
     */
    /**
     * Named commands Vouch can run as proof: a test suite, a smoke test, an end-to-end flow.
     * Read from the target branch like the rest of the policy, so a PR can't change what runs.
     * A contract lists the ones that apply (`checks:`); `vouch verify --run` runs them.
     */
    checks: z
      .record(
        z.string().regex(/^[a-z][\w-]*$/, "use lowercase letters, digits, '-' or '_', starting with a letter"),
        z.object({ run: z.string().min(1), timeoutSec: z.number().int().positive().max(3600).default(300) }).strict(),
      )
      .default({}),
    /**
     * Deliberate bugs: with --run, Vouch makes small bugs in the changed lines (one at a time) and
     * runs `test` (a name from checks) against each. A bug the tests don't catch means they don't
     * really prove that code. Changed lines only; at most `maxMutants`, within `timeBudgetSec`.
     */
    mutation: z
      .object({
        test: z.string().optional(),
        maxMutants: z.number().int().min(1).max(100).default(20),
        timeBudgetSec: z.number().int().positive().max(3600).default(300),
      })
      .strict()
      .prefault({}),
    budget: z
      .object({
        maxTokens: z.number().int().positive().default(300_000),
        triageModel: z.string().min(1).default("claude-haiku-5-5"),
      })
      .strict()
      .prefault({}),
    /**
     * `vouch run <contract>`: the sequential pipeline. Vouch hands the contract to the agent's own
     * CLI, verifies the result, and sends the findings back for up to `maxFixRounds` fixes, then
     * stops at the merge decision. Read from the target branch, so a change can't pick what runs.
     * `agent: command` runs `command` in a shell with the prompt on stdin and in $VOUCH_PROMPT_FILE.
     */
    run: z
      .object({
        agent: z.enum(["claude-code", "codex", "command"]).default("claude-code"),
        command: z.string().min(1).optional(),
        timeoutSec: z.number().int().positive().max(14_400).default(1800),
        maxFixRounds: z.number().int().min(0).max(10).default(3),
      })
      .strict()
      .refine((r) => r.agent !== "command" || r.command, { message: "agent: command needs a command to run", path: ["command"] })
      .prefault({}),
    /** Turning off a built-in rule is visible in every packet, with its reason. */
    override: z
      .array(z.object({ rule: RuleName, reason: z.string().trim().min(10, "say why in a sentence (at least 10 characters)") }))
      .default([]),
  })
  .strict();
export type MergePolicy = z.infer<typeof MergePolicy>;

export const DEFAULT_POLICY: MergePolicy = MergePolicy.parse({ policy: POLICY_VERSION });

export class PolicyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyParseError";
  }
}

export function parsePolicy(yamlText: string): MergePolicy {
  let data: unknown;
  try {
    data = parseYaml(yamlText);
  } catch (e) {
    throw new PolicyParseError(`.vouch/policy.yml is not valid YAML: ${(e as Error).message}`);
  }
  const result = MergePolicy.safeParse(data ?? {});
  if (!result.success) {
    throw new PolicyParseError(
      `.vouch/policy.yml is invalid:\n- ${result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n- ")}`,
    );
  }
  return result.data;
}

/**
 * Which specialist reviewers a change gets. Decided before any model call, from what is known
 * up front: the contract's declared risk and the size of the diff. Simple changes get the
 * verifier alone; high-risk or large changes get the whole team.
 */
export function reviewersFor(
  policy: MergePolicy,
  risk: RiskTier,
  diffKb: number,
): { depth: RiskTier; roles: ReviewerRole[]; reason: string; council: { seats: number; models: string[] } } {
  const v = policy.verification;
  const large = diffKb > v.largeDiffKb;
  const depth: RiskTier = large ? "high" : risk;
  const reason = large ? `diff is ${Math.round(diffKb)} KB, over the ${v.largeDiffKb} KB large-change limit` : `contract risk is ${risk}`;
  return { depth, roles: [...new Set(v[depth])], reason, council: v.council };
}

/** Recorded in the Proof Packet. */
export const OutcomeResult = z.object({
  decision: Outcome,
  mode: PolicyMode,
  /** Why it isn't one step more permissive; empty for auto. */
  reasons: z.array(z.string()),
  /** Built-in rules this team turned off, shown so a loosened gate is never silent. */
  overrides: z.array(z.object({ rule: RuleName, reason: z.string() })).default([]),
  /** Policy source: the target branch's file, or the built-in defaults. */
  source: z.enum(["target-branch", "defaults"]),
});
export type OutcomeResult = z.infer<typeof OutcomeResult>;

export interface OutcomeInput {
  verdict: Verdict;
  riskTier: RiskTier;
  changedFiles: string[];
  /** Computed by impact analysis: dependency manifests or lockfiles touched, public exports removed, widest reference count. */
  dependencyFiles: string[];
  removedExports: string[];
  maxDependents: number;
  contractStatus?: ContractCheck["status"];
  /** The contract's own floor: it can ask for more review, never less. */
  contractReview?: "always" | "sample";
  /** CI test results, when given. Auto needs them: proof that the cited tests actually ran and passed. */
  testRun?: { failed: number };
  /** Specialist reviews carried over from an earlier run (--recheck). Auto needs a full run. */
  reusedReviews?: string[];
  /** Vouch ran the tests itself (--run) and they passed before any deliberate bug: they count as having run. */
  testsRan?: boolean;
  /** Deliberate bugs in the changed lines that the tests didn't catch. */
  mutationSurvived?: number;
  /** The run was over the cost budget, so only a cheap triage check ran. */
  overBudget?: { estimatedTokens: number; maxTokens: number };
  policy: MergePolicy;
  source: OutcomeResult["source"];
}

/**
 * Deterministic merge decision. The model gathers evidence; this rule decides, so the
 * gate is auditable and stable. Each reason names what kept it from the next step up.
 */
export function decideOutcome(input: OutcomeInput): OutcomeResult {
  const { policy } = input;
  const off = new Set(policy.override.map((o) => o.rule));
  const on = (rule: RuleName) => !off.has(rule);
  const needs: string[] = [];

  if (input.verdict !== "pass") needs.push(`verdict is ${input.verdict}`);
  if (input.riskTier === "high") needs.push("high-risk change");
  if (input.contractStatus === "new") needs.push("the contract is new in this change, so nobody has approved it yet");
  if (input.contractStatus === "changed") needs.push("this change edits its own contract");
  if (input.contractReview === "always") needs.push("the contract asks for a person to review every change");
  if (input.overBudget) {
    needs.push(
      `over the cost budget (about ${Math.round(input.overBudget.estimatedTokens / 1000)}k tokens estimated, limit ${Math.round(input.overBudget.maxTokens / 1000)}k): only a cheap triage check ran, so this isn't fully verified`,
    );
  }

  for (const [rule, globs] of Object.entries(RULE_PATHS) as [RuleName, string[]][]) {
    if (!on(rule)) continue;
    const match = picomatch(globs, { dot: true });
    const hits = input.changedFiles.filter((f) => match(f));
    if (hits.length) needs.push(`${rule}: ${list(hits)}`);
  }
  if (policy.needsPerson.paths.length) {
    const match = picomatch(policy.needsPerson.paths, { dot: true });
    const hits = input.changedFiles.filter((f) => match(f));
    if (hits.length) needs.push(`team rule (needsPerson.paths): ${list(hits)}`);
  }
  if (on("dependencies") && input.dependencyFiles.length) needs.push(`dependencies: ${list(input.dependencyFiles)}`);
  if (on("removed-exports") && input.removedExports.length) needs.push(`removed-exports: ${list(input.removedExports)}`);
  if (on("blast-radius") && input.maxDependents > policy.needsPerson.blastRadius) {
    needs.push(`blast-radius: changed code is used in ${input.maxDependents} other files (limit ${policy.needsPerson.blastRadius})`);
  }

  const base = { mode: policy.mode, overrides: policy.override, source: input.source };
  if (needs.length) return { decision: "needs-you", reasons: needs, ...base };

  const sample: string[] = [];
  if (input.riskTier === "medium") sample.push("medium risk");
  if (!input.testRun && !input.testsRan) sample.push("no CI test results, so nothing shows the cited tests ran and passed (pass test-results, or run them with --run, to allow auto)");
  if (input.mutationSurvived) sample.push(`${input.mutationSurvived} deliberate bug(s) in the changed lines went uncaught by the tests`);
  if (input.contractReview === "sample") sample.push("the contract asks for at least a sampled review");
  if (input.reusedReviews?.length) sample.push(`${input.reusedReviews.join(", ")} review(s) reused from an earlier run (--recheck); auto needs a full run`);
  if (sample.length) return { decision: "sample", reasons: sample, ...base };

  return { decision: "auto", reasons: [], ...base };
}

function list(items: string[]): string {
  return items.length > 3 ? `${items.slice(0, 3).join(", ")} and ${items.length - 3} more` : items.join(", ");
}

/**
 * A rough estimate of one verification run's tokens, made before any model call: each call reads
 * the whole prompt (about 3.5 characters per token) plus its instructions, and writes an answer.
 * Deliberately on the high side, so a budget is never silently exceeded.
 */
export function estimateRunTokens(input: { promptChars: number; calls: number }): number {
  const perCallIn = Math.ceil(input.promptChars / 3.5) + 1_500;
  const perCallOut = 2_500;
  return input.calls * (perCallIn + perCallOut);
}
