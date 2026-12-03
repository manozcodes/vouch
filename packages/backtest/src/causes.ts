import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { structuredCall, type LlmOptions } from "@vouchdev/core";
import type { ProofPacket } from "@vouchdev/spec";
import { getIssue } from "./github.ts";
import { aucRange } from "./score.ts";
import { Store, type CasesFile } from "./store.ts";

/**
 * Did the Proof Packet name the real reason a PR was later reverted?
 *
 * For each reverted PR, the revert PR's own title and body say why it was rolled back.
 * A judge model reads that and one packet, blind to whether the packet is the reverted
 * PR's own or a control (another PR's packet from the same repo). The gap between the
 * two hit rates is what Vouch adds; the control rate is what a list of generic risks
 * would "hit" by chance.
 */

const Judgement = z.object({
  causeStated: z.boolean().describe("Does the revert text state a concrete technical reason?"),
  cause: z.string().describe("The stated reason in one line, or empty"),
  named: z.enum(["yes", "partly", "no"]),
  evidence: z.string().describe("The packet sentence that names it, or why not"),
});
export type Judgement = z.infer<typeof Judgement>;

const SYSTEM = `You grade a code-review report against what actually happened. A pull request was merged and later reverted. You get (1) the revert's title and description, which may explain why it was rolled back, and (2) a review report ("Proof Packet") written before merge about some pull request.

First decide causeStated: does the revert text give a concrete technical reason (a bug, a regression, a broken build or behaviour, a performance or compatibility problem)? "Reverting", "not ready", "bad merge", a bare link, or a product/scheduling decision is NOT a concrete technical reason.

If causeStated, decide named:
- yes: the report explicitly identifies this problem or its exact mechanism (e.g. it warns that the change breaks ESM imports, and the revert says ESM imports broke).
- partly: the report points at the same component or failure area but not the specific mechanism.
- no: the report doesn't mention it. Generic advice ("add more tests", "risk: medium") never counts.

Be strict: judge only what the report says, not what a reader might infer. If causeStated is false, set named to "no".`;

function packetText(p: ProofPacket): string {
  return [
    `Summary: ${p.summary}`,
    `Risk (${p.risk.tier}): ${p.risk.reasons.join(" | ")}`,
    `Could break: ${p.risk.blastRadius.join(" | ")}`,
    ...(p.risk.signals?.length ? [`Signals: ${p.risk.signals.join(" | ")}`] : []),
    ...p.criteria.map((c) => `${c.id} (${c.status}): ${c.reasoning}`),
  ].join("\n");
}

export interface CauseRecord {
  repo: string;
  pr: number;
  revertedBy: number;
  control: number;
  own: Judgement;
  ctrl: Judgement;
}

const SCORE = { yes: 1, partly: 0.5, no: 0 } as const;

/** Judge every reverted PR in `repo` that has a packet. Resumable: results are cached in causes.json. */
export async function judgeCauses(
  repo: string,
  opts: LlmOptions & { log?: (m: string) => void; concurrency?: number },
): Promise<CauseRecord[]> {
  const log = opts.log ?? (() => {});
  const store = new Store(repo);
  const { cases } = store.readJson<CasesFile>("cases.json");
  const withPacket = cases.filter((c) => store.has("packets", `${c.pr}.json`));
  const done = new Map<number, CauseRecord>(
    store.has("causes.json") ? store.readJson<CauseRecord[]>("causes.json").map((r) => [r.pr, r]) : [],
  );
  const reverted = withPacket.filter((c) => c.reverted && c.revertedBy);
  const queue = [...reverted.entries()].filter(([, c]) => !done.has(c.pr));
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await judgeOne(...next);
  };
  const judgeOne = async (i: number, c: (typeof reverted)[number]) => {
    // Control: the next PR in the repo (reverted or held), so both packets come from the same codebase.
    const others = withPacket.filter((o) => o.pr !== c.pr);
    if (!others.length) return;
    const control = others[i % others.length]!;
    const revert = await getIssue(repo, c.revertedBy!);
    const revertText = `Revert PR #${revert.number}: ${revert.title}\n\n${(revert.body ?? "").slice(0, 6000)}`;
    const judge = async (pr: number) => {
      const packet = store.readJson<ProofPacket>("packets", `${pr}.json`);
      const { data } = await structuredCall(Judgement, { system: SYSTEM, user: `## Revert\n\n${revertText}\n\n## Review report\n\n${packetText(packet)}` }, opts);
      return data;
    };
    const [own, ctrl] = await Promise.all([judge(c.pr), judge(control.pr)]);
    const rec: CauseRecord = { repo, pr: c.pr, revertedBy: c.revertedBy!, control: control.pr, own, ctrl };
    done.set(c.pr, rec);
    store.writeJson([...done.values()], "causes.json");
    log(`  #${c.pr} ${own.causeStated ? `cause: ${own.cause.slice(0, 70)} → own ${own.named}, control ${ctrl.named}` : "no technical cause stated"}`);
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 3) }, worker));
  // Keep the case order stable regardless of which worker finished first.
  const order = new Map(reverted.map((c, i) => [c.pr, i]));
  return [...done.values()].sort((a, b) => (order.get(a.pr) ?? 0) - (order.get(b.pr) ?? 0));
}

export interface CauseScore {
  judged: number;
  stated: number;
  own: { yes: number; partly: number; no: number; rate: number | null };
  control: { yes: number; partly: number; no: number; rate: number | null };
  /** P(own packet scores higher than a control packet), over stated causes. */
  auc: number | null;
  range: [number, number] | null;
}

export function scoreCauses(records: CauseRecord[]): CauseScore {
  const stated = records.filter((r) => r.own.causeStated);
  const tally = (pick: (r: CauseRecord) => Judgement) => {
    const t = { yes: 0, partly: 0, no: 0 };
    for (const r of stated) t[pick(r).named]++;
    return { ...t, rate: stated.length ? (t.yes + 0.5 * t.partly) / stated.length : null };
  };
  const own = stated.map((r) => SCORE[r.own.named]);
  const ctrl = stated.map((r) => SCORE[r.ctrl.named]);
  let wins = 0;
  for (const a of own) for (const b of ctrl) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return {
    judged: records.length,
    stated: stated.length,
    own: tally((r) => r.own),
    control: tally((r) => r.ctrl),
    auc: stated.length ? wins / (stated.length * stated.length) : null,
    range: aucRange(own, ctrl),
  };
}

export function renderCausesReport(repos: string[], records: CauseRecord[]): string {
  const s = scoreCauses(records);
  const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
  const row = (label: string, t: CauseScore["own"]) => `| ${label} | ${t.yes} | ${t.partly} | ${t.no} | ${pct(t.rate)} |`;
  return [
    "# Vouch backtest: did the packet name the real cause of the revert?",
    "",
    `Repos: ${repos.join(", ")}. ${s.judged} reverted PRs judged; ${s.stated} had a concrete technical cause in the revert PR.`,
    "",
    "| Packet | Named it | Partly | No | Hit rate (partly = ½) |",
    "|---|---|---|---|---|",
    row("The reverted PR's own packet", s.own),
    row("Control: another PR's packet, same repo", s.control),
    "",
    `**Own vs control (AUC):** ${s.auc?.toFixed(2) ?? "n/a"}${s.range ? ` (95% range ${s.range[0].toFixed(2)}–${s.range[1].toFixed(2)})` : ""}. 0.50 means the own packet names the cause no more often than an unrelated packet.`,
    "",
    "### Cases",
    "",
    "| PR | Revert | Stated cause | Own | Control | Evidence (own) |",
    "|---|---|---|---|---|---|",
    ...records.map((r) => {
      const esc = (t: string) => t.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160);
      return `| ${r.repo}#${r.pr} | #${r.revertedBy} | ${r.own.causeStated ? esc(r.own.cause) : "_none stated_"} | ${r.own.named} | ${r.ctrl.named} | ${esc(r.own.evidence)} |`;
    }),
    "",
    "Judge: one model call per packet, blind to which packet is the PR's own. Strict: generic advice never counts.",
    "",
  ].join("\n");
}

export async function causes(
  repos: string[],
  opts: LlmOptions & { log?: (m: string) => void; concurrency?: number },
): Promise<CauseScore> {
  const all: CauseRecord[] = [];
  for (const repo of repos) {
    opts.log?.(`=== ${repo}`);
    all.push(...(await judgeCauses(repo, opts)));
  }
  writeFileSync(join("backtest-data", "causes-report.md"), renderCausesReport(repos, all));
  return scoreCauses(all);
}
