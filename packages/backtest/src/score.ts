import type { ProofPacket } from "@vouchdev/spec";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store, type BacktestCase, type CasesFile, type RunRecord } from "./store.ts";

export interface Scored {
  case: BacktestCase;
  packet: ProofPacket;
}

interface Rate {
  n: number;
  flagged: number;
  failed: number;
}

export interface Score {
  repo: string;
  reverted: Rate;
  held: Rate;
  /** P(flag | reverted) / P(flag | held). >1 means flags concentrate on PRs that later broke. */
  lift: number | null;
  /** Mean graded risk score per group (see riskScore). */
  meanScore: { reverted: number | null; held: number | null };
  /** P(a random reverted PR scores higher than a random held PR); ties count half. 0.5 = no signal. */
  auc: number | null;
  /** AUC of each score component alone: which part carries the signal. */
  aucParts: { evidenceGap: number | null; riskTier: number | null };
  /** 95% bootstrap ranges for the AUCs above. With ~12 PRs per group these are wide; read them. */
  ranges: { auc: Range; evidenceGap: Range; riskTier: Range };
  criteria: Record<ProofPacket["criteria"][number]["status"], number>;
  bySource: Record<BacktestCase["intentSource"], { reverted: Rate; held: Rate }>;
  rows: Scored[];
  tokens: { input: number; output: number };
}

const rate = (rows: Scored[]): Rate => ({
  n: rows.length,
  flagged: rows.filter((r) => r.packet.verdict !== "pass").length,
  failed: rows.filter((r) => r.packet.verdict === "fail").length,
});
/**
 * Graded risk score in [0, 1], so PRs can be ranked rather than only bucketed.
 * 70% evidence gap (unproven = 1, weak = 0.5, proven = 0, averaged over criteria),
 * 20% risk tier (low 0, medium 0.5, high 1), 10% shipped code outside scope or denied.
 */
export function evidenceGap(p: Pick<ProofPacket, "criteria">): number {
  const w = { proven: 0, weak: 0.5, unproven: 1 } as const;
  return p.criteria.length ? p.criteria.reduce((t, c) => t + w[c.status], 0) / p.criteria.length : 1;
}
const tierValue = (p: Pick<ProofPacket, "risk">) => ({ low: 0, medium: 0.5, high: 1 })[p.risk.tier];

export function riskScore(p: Pick<ProofPacket, "criteria" | "risk" | "scope">): number {
  const gap = evidenceGap(p);
  const tier = tierValue(p);
  const scope = p.scope.outOfScope.length || p.scope.denied.length ? 1 : 0;
  return 0.7 * gap + 0.2 * tier + 0.1 * scope;
}

/** Mann–Whitney AUC: how well scores separate positives from negatives. */
export function auc(pos: number[], neg: number[]): number | null {
  if (!pos.length || !neg.length) return null;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

export type Range = [number, number] | null;

/**
 * 95% bootstrap range for an AUC: resample each group with replacement and recompute.
 * Seeded, so the same data always gives the same range.
 */
export function aucRange(pos: number[], neg: number[], iters = 2000, seed = 7): Range {
  if (!pos.length || !neg.length) return null;
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const resample = (xs: number[]) => xs.map(() => xs[Math.floor(rand() * xs.length)]!);
  const vals: number[] = [];
  for (let i = 0; i < iters; i++) vals.push(auc(resample(pos), resample(neg))!);
  vals.sort((a, b) => a - b);
  return [vals[Math.floor(iters * 0.025)]!, vals[Math.floor(iters * 0.975)]!];
}

const fmtRange = (r: Range) => (r ? ` (95% range ${r[0].toFixed(2)}–${r[1].toFixed(2)})` : "");

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (k: number, n: number) => (n ? `${Math.round((100 * k) / n)}%` : "—");

export function scoreRows(repo: string, rows: Scored[], runs: RunRecord[] = []): Score {
  const reverted = rate(rows.filter((r) => r.case.reverted));
  const held = rate(rows.filter((r) => !r.case.reverted));
  const pRev = reverted.n ? reverted.flagged / reverted.n : 0;
  const pHeld = held.n ? held.flagged / held.n : 0;
  const criteria = { proven: 0, weak: 0, unproven: 0 };
  for (const r of rows) for (const c of r.packet.criteria) criteria[c.status]++;
  const by = (src: BacktestCase["intentSource"]) => {
    const s = rows.filter((r) => r.case.intentSource === src);
    return { reverted: rate(s.filter((r) => r.case.reverted)), held: rate(s.filter((r) => !r.case.reverted)) };
  };
  const revScores = rows.filter((r) => r.case.reverted).map((r) => riskScore(r.packet));
  const heldScores = rows.filter((r) => !r.case.reverted).map((r) => riskScore(r.packet));
  const split = (f: (p: ProofPacket) => number) =>
    [rows.filter((r) => r.case.reverted).map((r) => f(r.packet)), rows.filter((r) => !r.case.reverted).map((r) => f(r.packet))] as const;
  return {
    repo,
    reverted,
    held,
    lift: reverted.n && held.n && pHeld > 0 ? pRev / pHeld : null,
    meanScore: { reverted: mean(revScores), held: mean(heldScores) },
    auc: auc(revScores, heldScores),
    aucParts: {
      evidenceGap: auc(rows.filter((r) => r.case.reverted).map((r) => evidenceGap(r.packet)), rows.filter((r) => !r.case.reverted).map((r) => evidenceGap(r.packet))),
      riskTier: auc(rows.filter((r) => r.case.reverted).map((r) => tierValue(r.packet)), rows.filter((r) => !r.case.reverted).map((r) => tierValue(r.packet))),
    },
    ranges: {
      auc: aucRange(revScores, heldScores),
      evidenceGap: aucRange(...split(evidenceGap)),
      riskTier: aucRange(...split(tierValue)),
    },
    criteria,
    bySource: { issue: by("issue"), pr: by("pr") },
    rows,
    tokens: runs.reduce(
      (t, r) => ({ input: t.input + (r.usage?.inputTokens ?? 0), output: t.output + (r.usage?.outputTokens ?? 0) }),
      { input: 0, output: 0 },
    ),
  };
}

/** Warn when the two groups drew their intent from different sources — the comparison is then confounded. */
export function sourceImbalance(s: Score): string | null {
  const share = (g: "reverted" | "held") => {
    const n = s.bySource.issue[g].n + s.bySource.pr[g].n;
    return n ? s.bySource.issue[g].n / n : null;
  };
  const r = share("reverted");
  const h = share("held");
  if (r === null || h === null || Math.abs(r - h) < 0.25) return null;
  return `Intent sources are imbalanced: ${pct(s.bySource.issue.reverted.n, s.reverted.n)} of reverted PRs vs ${pct(s.bySource.issue.held.n, s.held.n)} of held PRs had a linked issue. PR text describes the implementation, so the headline comparison is confounded — re-collect with \`--require-issue\`.`;
}

export function renderReport(s: Score): string {
  const imbalance = sourceImbalance(s);
  const totalCrit = s.criteria.proven + s.criteria.weak + s.criteria.unproven;
  const line = (label: string, r: Rate) => `| ${label} | ${r.n} | ${pct(r.flagged, r.n)} | ${pct(r.failed, r.n)} |`;
  return [
    `# Vouch backtest — ${s.repo}`,
    "",
    `Each merged PR got an Intent Contract drafted from its linked issue (or PR text), then an independent verifier judged whether the diff *proves* each criterion. Ground truth: whether a later PR reverted it.`,
    "",
    "| Group | PRs | Flagged (attention or fail) | Failed |",
    "|---|---|---|---|",
    line("Reverted later", s.reverted),
    line("Held", s.held),
    "",
    `**Lift:** ${s.lift === null ? "n/a" : `${s.lift.toFixed(2)}×`} — how much more often Vouch flags PRs that were later reverted than PRs that held.`,
    "",
    `**Graded score (AUC):** ${s.auc === null ? "n/a" : s.auc.toFixed(2)}${fmtRange(s.ranges.auc)} — chance a reverted PR gets a higher risk score than a held one (0.50 = no signal, 1.00 = perfect). Mean score: reverted ${s.meanScore.reverted?.toFixed(2) ?? "—"} vs held ${s.meanScore.held?.toFixed(2) ?? "—"}.`,
    "",
    `**Which part carries it:** evidence gap alone ${s.aucParts.evidenceGap?.toFixed(2) ?? "n/a"}${fmtRange(s.ranges.evidenceGap)} · risk tier alone ${s.aucParts.riskTier?.toFixed(2) ?? "n/a"}${fmtRange(s.ranges.riskTier)} (AUC each). The evidence gap is Vouch's core claim: criteria a change fails to prove predict breakage.`,
    "",
    `**Criteria:** ${totalCrit} total · ${pct(s.criteria.proven, totalCrit)} proven · ${pct(s.criteria.weak, totalCrit)} weak · ${pct(s.criteria.unproven, totalCrit)} unproven`,
    "",
    "### By intent source",
    "",
    "| Source | Reverted flagged | Held flagged |",
    "|---|---|---|",
    ...(["issue", "pr"] as const).map(
      (k) =>
        `| ${k === "issue" ? "Linked issue (honest)" : "PR text (leaks implementation)"} | ${pct(s.bySource[k].reverted.flagged, s.bySource[k].reverted.n)} of ${s.bySource[k].reverted.n} | ${pct(s.bySource[k].held.flagged, s.bySource[k].held.n)} of ${s.bySource[k].held.n} |`,
    ),
    "",
    "### Cases",
    "",
    "| PR | Truth | Verdict | Score | Risk | Proven / weak / unproven |",
    "|---|---|---|---|---|---|",
    ...s.rows
      .sort((a, b) => Number(b.case.reverted) - Number(a.case.reverted) || a.case.pr - b.case.pr)
      .map((r) => {
        const cnt = (st: string) => r.packet.criteria.filter((c) => c.status === st).length;
        return `| [#${r.case.pr}](${r.case.url}) ${r.case.title.replace(/\|/g, "\\|").slice(0, 60)} | ${r.case.reverted ? `reverted by #${r.case.revertedBy}` : "held"} | ${r.packet.verdict} | ${riskScore(r.packet).toFixed(2)} | ${r.packet.risk.tier} | ${cnt("proven")} / ${cnt("weak")} / ${cnt("unproven")} |`;
      }),
    "",
    "### Caveats",
    "",
    ...(imbalance ? [`- ⚠️ ${imbalance}`] : []),
    `- Small sample (${s.rows.length} PRs, one repo). Treat as a signal, not a result.`,
    "- The verifier sees only the diff, not the rest of the test suite; criteria covered by pre-existing tests read as *weak*.",
    "- A revert is not always a bug (product changes, flaky CI, release timing), and many bugs are fixed forward instead of reverted.",
    "",
    `<sub>Tokens: ${s.tokens.input.toLocaleString()} in / ${s.tokens.output.toLocaleString()} out</sub>`,
    "",
  ].join("\n");
}

export function score(repo: string): Score {
  const store = new Store(repo);
  const { cases } = store.readJson<CasesFile>("cases.json");
  const rows = cases
    .filter((c) => store.has("packets", `${c.pr}.json`))
    .map((c) => ({ case: c, packet: store.readJson<ProofPacket>("packets", `${c.pr}.json`) }));
  const runs = store.has("runs.json") ? store.readJson<RunRecord[]>("runs.json") : [];
  const s = scoreRows(repo, rows, runs);
  store.write(renderReport(s), "report.md");
  return s;
}

/** Rows with a packet, from one repo's backtest data. */
export function loadRows(repo: string): { rows: Scored[]; runs: RunRecord[] } {
  const store = new Store(repo);
  const { cases } = store.readJson<CasesFile>("cases.json");
  return {
    rows: cases
      .filter((c) => store.has("packets", `${c.pr}.json`))
      .map((c) => ({ case: c, packet: store.readJson<ProofPacket>("packets", `${c.pr}.json`) })),
    runs: store.has("runs.json") ? store.readJson<RunRecord[]>("runs.json") : [],
  };
}

/**
 * Score several repos as one sample (each repo's reverted/held pairs stay time-matched
 * within that repo). Writes backtest-data/pooled-report.md.
 */
export function scorePool(repos: string[]): Score {
  const parts = repos.map((repo) => ({ repo, ...loadRows(repo) }));
  const s = scoreRows(`pooled: ${repos.join(", ")}`, parts.flatMap((p) => p.rows), parts.flatMap((p) => p.runs));
  const perRepo = [
    "### Per repository",
    "",
    "| Repository | Reverted | Held | Mean score reverted | Mean score held |",
    "|---|---|---|---|---|",
    ...parts.map((p) => {
      const r = scoreRows(p.repo, p.rows);
      return `| ${p.repo} | ${r.reverted.n} | ${r.held.n} | ${r.meanScore.reverted?.toFixed(2) ?? "—"} | ${r.meanScore.held?.toFixed(2) ?? "—"} |`;
    }),
    "",
  ].join("\n");
  const md = renderReport(s).replace("### By intent source", `${perRepo}\n### By intent source`);
  writeFileSync(join("backtest-data", "pooled-report.md"), md);
  return s;
}
