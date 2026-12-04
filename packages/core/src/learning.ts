import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { IntentContract } from "@vouchdev/spec";
import { structuredCall, type LlmOptions } from "./llm.ts";

/**
 * Learning from how a team actually uses Vouch. Signals are recorded as plain JSON lines in
 * .vouch/signals.jsonl (committed, reviewable). `vouch learn` turns them into *proposed*
 * conventions; a human approves them into .vouch/learned.md before they shape any prompt.
 */
export type Signal = (
  | { key: string; type: "feedback"; at: string; contract: string; finding: string; kind: string; text: string; verdict: "confirm" | "dismiss"; reason?: string }
  | { key: string; type: "contract-edit"; at: string; contract: string; changes: string[] }
  | { key: string; type: "outcome"; at: string; contract?: string; commit: string; revertedBy: string; reason: string; packetVerdict?: string }
  | { key: string; type: "suggested-test"; at: string; contract: string; path: string; fate: "kept" | "edited" | "deleted" }
) & {
  /** Who recorded it (git user.name). signals.jsonl is plain text anyone can edit in a change, so
   * proposals show whose evidence they rest on. */
  by?: string;
};

/** Who the evidence behind a proposal comes from, and a warning if one person dominates it. */
export function signalProvenance(signals: Signal[]): { counts: [string, number][]; warning?: string } {
  const counts = new Map<string, number>();
  for (const s of signals) counts.set(s.by ?? "unknown", (counts.get(s.by ?? "unknown") ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  const [top, n] = sorted[0] ?? ["", 0];
  const warning =
    signals.length >= 5 && n / signals.length > 0.7 && sorted.length >= 1
      ? `${n} of ${signals.length} new signals come from ${top}; make sure they reflect the team, not one person (or one edited file)`
      : undefined;
  return { counts: sorted, ...(warning ? { warning } : {}) };
}

/** How a person changed a drafted contract before committing it: the clearest record of their intent style. */
export function contractEdits(draft: IntentContract, final: IntentContract): string[] {
  const out: string[] = [];
  if (draft.title !== final.title) out.push(`title: "${draft.title}" → "${final.title}"`);
  if (draft.risk !== final.risk) out.push(`risk: ${draft.risk} → ${final.risk}`);
  const d = new Map(draft.criteria.map((c) => [c.id, c.text]));
  const f = new Map(final.criteria.map((c) => [c.id, c.text]));
  for (const [id, text] of f) {
    if (!d.has(id)) out.push(`added criterion ${id}: "${text}"`);
    else if (d.get(id) !== text) out.push(`reworded ${id}: "${d.get(id)}" → "${text}"`);
  }
  for (const [id, text] of d) if (!f.has(id)) out.push(`removed criterion ${id}: "${text}"`);
  for (const list of ["allow", "deny"] as const) {
    const before = new Set(draft.scope[list]);
    const after = new Set(final.scope[list]);
    for (const g of after) if (!before.has(g)) out.push(`scope.${list} added "${g}"`);
    for (const g of before) if (!after.has(g)) out.push(`scope.${list} removed "${g}"`);
  }
  if (squash(draft.intent) !== squash(final.intent)) out.push(`intent rewritten: "${final.intent}"`);
  if ((draft.request ?? "") !== (final.request ?? "")) out.push(final.request === undefined ? "original request removed" : "original request changed");
  return out;
}
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export function parseSignals(text: string): Signal[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Signal];
      } catch {
        return []; // a hand-edited bad line shouldn't stop learning
      }
    });
}

/** One line of evidence per signal, for the model and for humans reading the proposal. */
export function describeSignal(s: Signal): string {
  switch (s.type) {
    case "feedback":
      return `Reviewer ${s.verdict === "confirm" ? "CONFIRMED" : "DISMISSED"} ${s.kind} finding on ${s.contract}: "${s.text}"${s.reason ? ` — reason: ${s.reason}` : ""}`;
    case "contract-edit":
      return `Before committing contract ${s.contract}, a person changed the draft: ${s.changes.join("; ")}`;
    case "outcome":
      return `Commit ${s.commit.slice(0, 8)}${s.contract ? ` (contract ${s.contract})` : ""} was reverted by ${s.revertedBy.slice(0, 8)}: ${s.reason}${s.packetVerdict ? ` — Vouch's verdict had been ${s.packetVerdict}` : ""}`;
    case "suggested-test":
      return `A test Vouch drafted for ${s.contract} (${s.path}) was ${s.fate} by the team`;
  }
}

const Proposal = z.object({
  conventions: z.array(
    z.object({
      rule: z.string().describe("One imperative, specific convention"),
      appliesTo: z.enum(["contracts", "verification", "tests", "all"]),
      evidence: z.string().describe("Which signals support it, briefly (e.g. 'dismissed 3 times')"),
    }),
  ),
  dropped: z.array(z.string()).describe("Existing conventions removed because the evidence contradicts them"),
});
export type Convention = z.infer<typeof Proposal>["conventions"][number];

const SYSTEM = `You maintain a short list of conventions that Vouch follows in one software repository. Vouch drafts Intent Contracts (intent, acceptance criteria, scope, risk), verifies code changes against them, and drafts missing tests. The list is shown to Vouch on every run, so it must change Vouch's behaviour for this team.

You get the repository profile, the current approved conventions, and signals recorded from how the team used Vouch: findings reviewers confirmed or dismissed, edits people made to drafted contracts, changes that were later reverted, and drafted tests the team kept, edited or deleted.

Rules:
- Learn only what the evidence supports: a pattern seen at least twice, or once with an explicit reason. Never invent preferences.
- Each convention is one specific, actionable instruction for the drafter, verifier or test writer (e.g. "Write criteria as Given/When/Then", "Don't flag missing tests for files under migrations/; they're checked by the migration runner", "Treat changes to config/defaults.yml as high risk; two such changes were reverted").
- Keep existing conventions unless new evidence contradicts them; list the ones you remove in dropped.
- At most 15 conventions, most impactful first. No secrets, credentials or personal data.
- If the signals teach nothing new, return the current conventions unchanged.`;

/** Ask the model to turn signals into proposed conventions. Nothing is applied until a human approves. */
export async function proposeLearnings(
  input: { profile: string; current: Convention[]; signals: Signal[] },
  opts?: LlmOptions,
): Promise<{ conventions: Convention[]; dropped: string[]; usage: { inputTokens: number; outputTokens: number } }> {
  const user = [
    `## Repository profile\n\n${input.profile.trim() || "(none yet)"}`,
    `## Current approved conventions\n\n${input.current.length ? input.current.map((c) => `- [${c.appliesTo}] ${c.rule} (evidence: ${c.evidence})`).join("\n") : "(none yet)"}`,
    `## Signals (${input.signals.length}, oldest first)\n\n${input.signals.slice(-200).map((s) => `- ${describeSignal(s)}`).join("\n")}`,
  ].join("\n\n");
  const { data, usage } = await structuredCall(Proposal, { system: SYSTEM, user }, opts);
  return { conventions: data.conventions.slice(0, 15), dropped: data.dropped, usage };
}

/** .vouch/learned.md: approved conventions plus how many signals they were learned from. */
export function renderLearned(conventions: Convention[], signalsSeen: number): string {
  return [
    "---",
    "vouch-learned: 1",
    `signals: ${signalsSeen}`,
    "---",
    "",
    "# Team conventions",
    "",
    "Approved conventions Vouch follows in this repository. `vouch learn` proposes changes from recorded signals; nothing here takes effect until a person approves it. Edit freely.",
    "",
    ...(conventions.length ? conventions.map((c) => `- **[${c.appliesTo}]** ${c.rule} _(evidence: ${c.evidence})_`) : ["_No conventions yet._"]),
    "",
  ].join("\n");
}

const LINE = /^- \*\*\[(contracts|verification|tests|all)\]\*\* (.+?)(?: _\(evidence: (.*)\)_)?$/;

export function parseLearned(text: string): { conventions: Convention[]; signalsSeen: number } {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  const meta = fm ? ((parseYaml(fm[1]!) ?? {}) as { signals?: number }) : {};
  const conventions: Convention[] = [];
  for (const line of text.split("\n")) {
    const m = LINE.exec(line.trim());
    if (m) conventions.push({ appliesTo: m[1] as Convention["appliesTo"], rule: m[2]!, evidence: m[3] ?? "added by hand" });
  }
  return { conventions, signalsSeen: Number(meta.signals ?? 0) };
}

/**
 * The repository context every prompt gets: the detected profile and the approved conventions
 * relevant to the step (`contracts`, `verification` or `tests`). Empty when Vouch knows nothing yet.
 */
export function repoGuidance(profile: string | undefined, learned: string | undefined, step: "contracts" | "verification" | "tests"): string {
  const parts: string[] = [];
  const stack = (profile ?? "")
    .split("\n")
    .filter((l) => l.startsWith("**"))
    .join("\n");
  if (stack) parts.push(`Stack (detected):\n${stack}`);
  const rules = learned ? parseLearned(learned).conventions.filter((c) => c.appliesTo === step || c.appliesTo === "all") : [];
  if (rules.length) parts.push(`The team's approved conventions (follow them):\n${rules.map((c) => `- ${c.rule}`).join("\n")}`);
  return parts.length ? `## This repository\n\n${parts.join("\n\n")}` : "";
}
