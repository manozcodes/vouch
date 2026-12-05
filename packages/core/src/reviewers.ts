import { z } from "zod";
import { RiskTier, type CriterionResult, type ReviewerRole } from "@vouchdev/spec";
import { FENCE_RULE } from "./injection.ts";
import { structuredCall, type LlmOptions } from "./llm.ts";

/**
 * Specialist reviewers. Each one reads the same change with one job, read-only, alongside the
 * main verifier: in reviews of code (and of AI judges), distinct roles find more problems than
 * everyone using the same general checklist. Their findings never decide anything by
 * themselves: fixed rules below turn them into verdict inputs.
 */

const Severity = z.enum(["blocking", "note"]);

const SecurityOutput = z.object({
  findings: z.array(
    z.object({
      severity: Severity.describe("blocking: a person must look before this merges. note: worth knowing, not a blocker."),
      file: z.string().describe("The file the finding is about, or an empty string"),
      text: z.string(),
    }),
  ),
});

const SideEffectsOutput = z.object({
  tier: RiskTier,
  reasons: z.array(z.string()).describe("At most 5, the most likely first"),
  blastRadius: z.array(z.string()).describe("At most 5, the most likely first"),
});

const TestStrengthOutput = z.object({
  criteria: z.array(
    z.object({
      id: z.string(),
      provesIt: z.boolean().describe("Would the cited test FAIL if this criterion were violated?"),
      why: z.string(),
    }),
  ),
});

const ROLE_SYSTEM: Record<ReviewerRole, string> = {
  security: `You are a security reviewer for one code change. Your only job: what in this change could be exploited or leak, or weakens a protection? Look for injection, missing authorisation or authentication checks, secrets in code or logs, unsafe deserialisation, path traversal, permission or token scope widening, unsafe defaults, and new dependencies or CI steps that run untrusted code. Ignore style, naming, test coverage and correctness bugs that aren't security problems; other reviewers cover those. Report nothing rather than something speculative: each finding names the concrete line or behaviour. Mark "blocking" only when a person must look before this merges.`,
  "side-effects": `You are a side-effects reviewer for one code change. Your only job: what ELSE could this change break, beyond what its contract asks for? Changes are most often rolled back for side effects nobody wrote a criterion for. Consider callers and users of changed code, changed defaults and constants, removed or renamed exports, packaging and module loading, data shape and persistence, concurrency, performance, and config. Use the computed Impact section as fact, including which manifest section each added dependency is in: never call a dev or test dependency a runtime one. tier: high if it touches money, auth, security, data migration or deletion, concurrency or public API contracts, or changes behaviour others rely on; low for docs, tests, copy, isolated UI or purely additive code nothing uses yet; else medium. reasons: one concrete worry per line, at most 5, the most likely first; leave out anything speculative. blastRadius: what could break, at most 5, most likely first.`,
  "test-strength": `You are a test-strength reviewer. Another reviewer claimed some acceptance criteria are PROVEN by tests in this change. Your only job is to challenge each claim: would the cited test actually FAIL if the criterion were violated? A test proves nothing if it asserts what it just set up (tautological), mocks the very code under test, asserts only that something didn't throw, checks a value unrelated to the criterion, or is skipped. Judge only the criteria listed under "Claims to check". When unsure, say it doesn't prove it.`,
};

export type SpecialistFinding = { id: string; severity: "blocking" | "note"; text: string };
export interface SpecialistReview {
  role: ReviewerRole;
  model: string;
  findings: SpecialistFinding[];
  votes?: { seat: number; model: string; tier: z.infer<typeof RiskTier> }[];
  tier?: z.infer<typeof RiskTier>;
  reused?: boolean;
}

/**
 * Which earlier reviews can stand in for a re-run: those that found nothing blocking. Test
 * strength never does: it judges this run's "proven" claims, which change every run.
 */
export function reusableReviews(previous: SpecialistReview[] | undefined, roles: ReviewerRole[]): SpecialistReview[] {
  return (previous ?? []).filter(
    (r) => roles.includes(r.role) && r.role !== "test-strength" && !r.findings.some((f) => f.severity === "blocking"),
  );
}

/**
 * Merge the seats' lists into one a person can read: take each seat's first item, then each
 * seat's second, and so on, so every seat's top worries come first. Exact repeats are listed
 * once. Stops at `cap`; `more` is how many distinct items were left out.
 */
export function mergeSeatLists(lists: string[][], cap = 8): { shown: string[]; more: number } {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (let i = 0; i < Math.max(0, ...lists.map((l) => l.length)); i++) {
    for (const l of lists) {
      const item = l[i]?.trim();
      if (item && !seen.has(item)) {
        seen.add(item);
        ordered.push(item);
      }
    }
  }
  return { shown: ordered.slice(0, cap), more: Math.max(0, ordered.length - cap) };
}

/** Seats for the side-effects council (see the policy's verification.council). */
export interface Council {
  seats: number;
  models: string[];
}
const ORDER = { low: 0, medium: 1, high: 2 } as const;

const PREFIX: Record<ReviewerRole, string> = { security: "X", "side-effects": "E", "test-strength": "W" };

/** Run the parallel specialists (security, side-effects) against the shared change context. */
export async function runParallelSpecialists(roles: ReviewerRole[], context: string, opts?: LlmOptions, council: Council = { seats: 1, models: [] }) {
  const calls = roles
    .filter((r) => r !== "test-strength")
    .map(async (role) => {
      const system = `${ROLE_SYSTEM[role]}\n\n${FENCE_RULE}`;
      if (role === "security") {
        const { data, model, usage } = await structuredCall(SecurityOutput, { system, user: context }, opts);
        const findings = data.findings.map((f, i) => ({
          id: `${PREFIX.security}${i + 1}`,
          severity: f.severity,
          text: f.file ? `${f.file}: ${f.text}` : f.text,
        }));
        return { review: { role, model, findings } as SpecialistReview, usage };
      }
      // Independent seats: same question, separate calls, no seat sees another's answer.
      const seats = await Promise.all(
        Array.from({ length: Math.max(1, council.seats) }, (_, i) => {
          const m = council.models.length ? council.models[i % council.models.length] : undefined;
          return structuredCall(SideEffectsOutput, { system, user: context }, m ? { ...opts, model: m } : opts);
        }),
      );
      const usage = seats.reduce((a, s) => ({ inputTokens: a.inputTokens + s.usage.inputTokens, outputTokens: a.outputTokens + s.usage.outputTokens }), { inputTokens: 0, outputTokens: 0 });
      const tier = seats.map((s) => s.data.tier).reduce((a, b) => (ORDER[b] > ORDER[a] ? b : a));
      // Each seat's top worries first, capped: three seats' full lists are too long to read.
      const reasons = mergeSeatLists(seats.map((s) => s.data.reasons.slice(0, 5)));
      const data = {
        tier,
        reasons: reasons.shown,
        blastRadius: mergeSeatLists(seats.map((s) => s.data.blastRadius.slice(0, 5)), 6).shown,
      };
      const findings = data.reasons.map((text, i) => ({ id: `${PREFIX["side-effects"]}${i + 1}`, severity: "note" as const, text }));
      if (reasons.more) {
        findings.push({ id: `${PREFIX["side-effects"]}${findings.length + 1}`, severity: "note" as const, text: `${reasons.more} more ${reasons.more === 1 ? "worry" : "worries"} from individual seats not listed; each seat's top ones are above` });
      }
      const votes = seats.map((s, i) => ({ seat: i + 1, model: s.model, tier: s.data.tier }));
      const review: SpecialistReview = { role, model: seats[0]!.model, findings, tier, ...(seats.length > 1 ? { votes } : {}) };
      return { review, usage, sideEffects: data };
    });
  return Promise.all(calls);
}

/**
 * Challenge the "proven" claims. Runs after the main verifier, because it needs its claims.
 * Returns the ids it found don't prove anything, with why.
 */
export async function runTestStrength(context: string, criteria: CriterionResult[], opts?: LlmOptions) {
  const claims = criteria.filter((c) => c.status === "proven");
  if (!claims.length) return undefined;
  const user = [
    context,
    `## Claims to check\n\n${claims
      .map((c) => `- ${c.id}: proven by ${c.evidence.map((e) => `${e.file}${e.test ? ` › ${e.test}` : ""}`).join(", ") || "(no evidence cited)"}. Reasoning given: ${c.reasoning}`)
      .join("\n")}`,
  ].join("\n\n");
  const { data, model, usage } = await structuredCall(TestStrengthOutput, { system: `${ROLE_SYSTEM["test-strength"]}\n\n${FENCE_RULE}`, user }, opts);
  const claimed = new Set(claims.map((c) => c.id));
  const weak = data.criteria.filter((c) => claimed.has(c.id) && !c.provesIt);
  const findings = weak.map((c, i) => ({ id: `${PREFIX["test-strength"]}${i + 1}`, severity: "blocking" as const, text: `${c.id}: ${c.why}` }));
  return { review: { role: "test-strength" as const, model, findings }, usage, weak };
}
