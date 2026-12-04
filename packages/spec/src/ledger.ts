import { z } from "zod";
import { RiskTier } from "./contract.ts";
import { Verdict } from "./packet.ts";
import { Outcome, PolicyMode } from "./policy.ts";
import { ReviewerRole } from "./roles.ts";

/**
 * Ledger: an append-only record of every merge decision and what happened to the PR afterwards.
 * One JSONL file per month (`2026-12.jsonl`) on a `vouch-ledger` branch, so it needs no server
 * and anyone can audit it. Lines are never edited: an outcome is a new line about an old decision.
 */
export const LEDGER_VERSION = 1;
export const LEDGER_BRANCH = "vouch-ledger";

/** Text from commits and PRs is attacker-controlled: cap it so a line can't balloon. */
const short = (max: number) => z.string().max(max);

export const AgentInfo = z.object({
  /** claude-code, cursor, copilot, codex, devin, aider, gemini; "none" when nothing marks an agent. */
  agent: short(40),
  /** As the agent wrote it, e.g. "Claude Opus 5.5". */
  model: short(80).optional(),
  /** What gave it away. */
  via: z.enum(["trailer", "author", "branch", "none"]),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

export const DecisionEvent = z.object({
  ledger: z.literal(LEDGER_VERSION),
  type: z.literal("decision"),
  at: z.string(),
  pr: z.number().int().positive(),
  /** The PR's head commit the decision is about. */
  headSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  contract: short(100),
  decision: Outcome,
  mode: PolicyMode,
  verdict: Verdict,
  risk: RiskTier,
  agent: AgentInfo,
  /** How much checking the decision rested on: the depth, the specialist reviewers, the council seats. */
  checks: z
    .object({
      depth: RiskTier,
      roles: z.array(ReviewerRole),
      seats: z.number().int().positive().optional(),
    })
    .optional(),
  usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), model: short(80) }).optional(),
});
export type DecisionEvent = z.infer<typeof DecisionEvent>;

/**
 * What happened to a PR, recorded once it has settled (7 days after merging, or when closed).
 * - merged          – merged, and nothing below happened within 7 days
 * - reverted        – a later commit reverted it within 7 days
 * - hot-fixed       – a later "fix" commit within 7 days touched the same files and named the PR
 * - changes-requested – a reviewer asked for changes on the commit that was decided
 * - closed          – closed without merging
 */
export const LedgerResult = z.enum(["merged", "reverted", "hot-fixed", "changes-requested", "closed"]);
export type LedgerResult = z.infer<typeof LedgerResult>;

export const OutcomeEvent = z.object({
  ledger: z.literal(LEDGER_VERSION),
  type: z.literal("outcome"),
  at: z.string(),
  pr: z.number().int().positive(),
  /** The commit that merged (the PR's head at merge time), or the last head when closed. */
  headSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  result: LedgerResult,
  /** The reverting or fixing commit, or the reviewer. */
  detail: short(200).optional(),
});
export type OutcomeEvent = z.infer<typeof OutcomeEvent>;

export const LedgerEvent = z.discriminatedUnion("type", [DecisionEvent, OutcomeEvent]);
export type LedgerEvent = z.infer<typeof LedgerEvent>;

/** The monthly file an event goes in, by its timestamp. */
export function ledgerFile(at: string): string {
  return `${at.slice(0, 7)}.jsonl`;
}

/** Parse ledger lines. Lines that don't validate (a newer format, a bad edit) are skipped and counted. */
export function parseLedger(text: string): { events: LedgerEvent[]; skipped: number } {
  const events: LedgerEvent[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = LedgerEvent.safeParse(JSON.parse(line));
      if (r.success) events.push(r.data);
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { events, skipped };
}

const AGENTS: { agent: string; match: RegExp }[] = [
  { agent: "claude-code", match: /claude|anthropic/i },
  { agent: "cursor", match: /cursor/i },
  { agent: "copilot", match: /copilot/i },
  { agent: "codex", match: /codex|openai|chatgpt/i },
  { agent: "devin", match: /devin/i },
  { agent: "aider", match: /aider/i },
  { agent: "gemini", match: /gemini|jules/i },
];
const TRAILER = /^co-authored-by:\s*([^<\n]+?)\s*<([^>\n]*)>/gim;
const BRANCH = /^(claude|codex|cursor|copilot|devin|jules|aider)[/-]/i;

/**
 * Which agent wrote a PR, from the evidence it leaves: a Co-Authored-By trailer in its commits,
 * a bot author, or a branch prefix, in that order. Record-keeping only, never a gate: every
 * signal here can be faked by whoever writes the commits.
 */
export function detectAgent(input: { commitMessages: string[]; author?: { login?: string; type?: string }; headRef?: string }): AgentInfo {
  for (const message of input.commitMessages) {
    for (const m of message.matchAll(TRAILER)) {
      const name = m[1]!.trim();
      const hit = AGENTS.find((a) => a.match.test(`${name} ${m[2]}`));
      if (hit) {
        const model = name.replace(/\s*\(.*\)\s*$/, "");
        return { agent: hit.agent, ...(model.toLowerCase() !== hit.agent && /\d/.test(model) ? { model: model.slice(0, 80) } : {}), via: "trailer" };
      }
    }
  }
  const login = input.author?.login ?? "";
  if (input.author?.type === "Bot" || /\[bot\]$/.test(login) || login === "Copilot") {
    const hit = AGENTS.find((a) => a.match.test(login));
    if (hit) return { agent: hit.agent, via: "author" };
  }
  const b = BRANCH.exec(input.headRef ?? "");
  if (b) {
    const hit = AGENTS.find((a) => a.match.test(b[1]!));
    if (hit) return { agent: hit.agent, via: "branch" };
  }
  return { agent: "none", via: "none" };
}

export interface Judged {
  decision: DecisionEvent;
  outcome: OutcomeEvent;
  /** For a decision that said the PR could merge (auto or sample): was it fine as merged? */
  right?: boolean;
}

/**
 * Pair each settled PR's outcome with the decision about the commit that merged, and judge the
 * ones that said "may merge" (auto or sample). Right: merged and nothing went wrong in 7 days.
 * Wrong: reverted, hot-fixed, or a reviewer asked for changes on that commit. needs-you
 * decisions and closed PRs aren't judged: holding a PR for a person is never the costly mistake.
 */
export function judge(events: LedgerEvent[]): Judged[] {
  const decisions = new Map<string, DecisionEvent>();
  for (const e of events) if (e.type === "decision") decisions.set(`${e.pr}@${e.headSha}`, e); // latest wins
  const out: Judged[] = [];
  const seen = new Set<number>();
  for (const e of events) {
    if (e.type !== "outcome" || seen.has(e.pr)) continue;
    seen.add(e.pr);
    const d = decisions.get(`${e.pr}@${e.headSha}`);
    if (!d) continue;
    const mayMerge = d.decision !== "needs-you";
    out.push({
      decision: d,
      outcome: e,
      ...(mayMerge && e.result !== "closed" ? { right: e.result === "merged" } : {}),
    });
  }
  return out;
}

/** When shadow mode has earned the right to suggest going live. Agreed in docs/ROADMAP.md. */
export const GO_LIVE = { minDecisions: 20, minAgreement: 0.95 } as const;

export interface LedgerStats {
  decisions: number;
  byDecision: Record<Outcome, number>;
  judged: number;
  right: number;
  /** right / judged, or undefined when nothing is judged yet. */
  agreement?: number;
  /**
   * Settled PRs that can't be judged: no decision about the commit that merged (its last run
   * was cancelled or failed, or it was pushed after the last check). Shown so a shrinking sample
   * is visible, never silently counted as right.
   */
  unscored: number;
  /** Judged decisions per agent, so teams can see which agents earn trust. */
  byAgent: Record<string, { judged: number; right: number }>;
  /**
   * Judged decisions per checking setup ("verifier only", "verifier + security, side-effects ×3
   * seats"…), so teams can see from their own history which setups get it right.
   */
  byChecks: Record<string, { judged: number; right: number }>;
  readyForLive: boolean;
}

export function ledgerStats(events: LedgerEvent[]): LedgerStats {
  const byDecision: Record<Outcome, number> = { auto: 0, sample: 0, "needs-you": 0 };
  let decisions = 0;
  for (const e of events) {
    if (e.type !== "decision") continue;
    decisions++;
    byDecision[e.decision]++;
  }
  const all = judge(events);
  const judged = all.filter((j) => j.right !== undefined);
  const decided = new Set(events.filter((e) => e.type === "decision").map((e) => e.pr));
  const firstOutcome = new Map<number, OutcomeEvent>();
  for (const e of events) if (e.type === "outcome" && !firstOutcome.has(e.pr)) firstOutcome.set(e.pr, e);
  const paired = new Set(all.map((j) => j.outcome.pr));
  const unscored = [...firstOutcome.values()].filter((o) => o.result !== "closed" && decided.has(o.pr) && !paired.has(o.pr)).length;
  const right = judged.filter((j) => j.right).length;
  const byAgent: LedgerStats["byAgent"] = {};
  const byChecks: LedgerStats["byChecks"] = {};
  for (const j of judged) {
    const a = (byAgent[j.decision.agent.agent] ??= { judged: 0, right: 0 });
    a.judged++;
    if (j.right) a.right++;
    const k = (byChecks[checksLabel(j.decision.checks)] ??= { judged: 0, right: 0 });
    k.judged++;
    if (j.right) k.right++;
  }
  const agreement = judged.length ? right / judged.length : undefined;
  return {
    decisions,
    byDecision,
    judged: judged.length,
    right,
    ...(agreement !== undefined ? { agreement } : {}),
    unscored,
    byAgent,
    byChecks,
    readyForLive: judged.length >= GO_LIVE.minDecisions && (agreement ?? 0) >= GO_LIVE.minAgreement,
  };
}

/** A short name for a checking setup, used to group the ledger's stats. */
export function checksLabel(checks: DecisionEvent["checks"]): string {
  if (!checks) return "not recorded";
  if (!checks.roles.length) return "verifier only";
  const roles = checks.roles.map((r) => (r === "side-effects" && checks.seats && checks.seats > 1 ? `side-effects ×${checks.seats} seats` : r));
  return `verifier + ${roles.join(", ")}`;
}
