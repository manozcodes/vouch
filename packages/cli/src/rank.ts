import { analyzeImpact, changedManifests, findExistingTests, resolveBackend, verifyChange } from "@vouchdev/core";
import { reviewersFor, type ProofPacket } from "@vouchdev/spec";
import { costLine, estimateUsd, withProgress, type Ctx } from "./context.ts";
import { pickContract } from "./commands.ts";
import { readGuidance } from "./learn.ts";
import { LocalRepo } from "./repo.ts";
import { trustedConfig } from "./trusted.ts";

/**
 * `vouch rank`: best of N. Several attempts at the same contract (branches or worktrees from
 * parallel agents) are each verified the same way, and a fixed order ranks them. Picking the
 * winner of N attempts works far better with an automatic check than by eye; Vouch is that check.
 */
export interface RankOptions {
  contract: string;
  branches: string[];
  base?: string;
  json?: boolean;
  maxDiffKb?: number;
}

export interface Ranked {
  branch: string;
  packet?: ProofPacket;
  diffKb: number;
  /** Why it couldn't be verified (no changes, diff too large, unknown branch). */
  skipped?: string;
}

const VERDICT = { pass: 0, attention: 1, fail: 2 } as const;
const OUTCOME = { auto: 0, sample: 1, "needs-you": 2 } as const;
const RISK = { low: 0, medium: 1, high: 2 } as const;

/**
 * The ranking, best first. Deterministic and in this order: verdict, merge decision, criteria
 * proven, criteria weakly proven, risk, files outside scope, then the smaller diff.
 */
export function rankAttempts(attempts: Ranked[]): Ranked[] {
  const key = (r: Ranked) => {
    const p = r.packet!;
    const count = (s: string) => p.criteria.filter((c) => c.status === s).length;
    return [
      VERDICT[p.verdict],
      p.outcome ? OUTCOME[p.outcome.decision] : 1,
      -count("proven"),
      -count("weak"),
      RISK[p.risk.tier],
      p.scope.outOfScope.length + p.scope.denied.length * 10,
      r.diffKb,
    ];
  };
  const verified = attempts.filter((a) => a.packet);
  verified.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return a.branch.localeCompare(b.branch);
  });
  return [...verified, ...attempts.filter((a) => !a.packet)];
}

export async function rank(ctx: Ctx, opts: RankOptions): Promise<Ranked[]> {
  if (opts.branches.length < 2) throw new Error("Give at least two branches to compare: vouch rank <contract> <branch> <branch> [...]");
  const repo = new LocalRepo(ctx.cwd);
  const base = opts.base ?? repo.defaultBase();
  const trusted = trustedConfig(repo, base);
  const { path } = pickContract(repo, opts.contract);
  const { contract } = trusted.contract(path); // every attempt is judged by the same rules
  const eco = trusted.ecosystems();
  const policy = trusted.policy();
  const maxKb = opts.maxDiffKb ?? 300;
  const targetTip = repo.resolve(base);

  const attempts: Ranked[] = [];
  for (const branch of opts.branches) {
    let change: { mergeBase: string; diff: string };
    try {
      change = repo.changeBetween(base, branch);
    } catch {
      attempts.push({ branch, diffKb: 0, skipped: `no branch or commit named "${branch}"` });
      continue;
    }
    const diffKb = Buffer.byteLength(change.diff) / 1024;
    if (!change.diff.trim()) {
      attempts.push({ branch, diffKb, skipped: `no changes since ${base}` });
      continue;
    }
    if (diffKb > maxKb) {
      attempts.push({ branch, diffKb, skipped: `${Math.round(diffKb)} KB of diff, over the ${maxKb} KB limit` });
      continue;
    }
    const { tests } = findExistingTests(repo, change.mergeBase, contract, change.diff, 24, eco);
    const impact = analyzeImpact(repo, change.mergeBase, change.diff, 12, targetTip, eco);
    const plan = reviewersFor(policy.policy, contract.risk, diffKb);
    const sha = repo.resolve(branch);
    const manifests = changedManifests(
      change.diff,
      (p) => {
        try {
          return repo.show(sha, p);
        } catch {
          return undefined;
        }
      },
      eco,
    );
    const { packet, usage } = await withProgress(ctx, `Verifying ${branch}`, () =>
      verifyChange(
        {
          contract,
          diff: change.diff,
          subject: { repo: repo.slug(), headSha: repo.resolve(branch) },
          existingTests: tests,
          impact,
          manifests,
          guidance: readGuidance(repo, "verification", trusted),
          policy,
          reviewers: plan.roles,
          council: plan.council,
          budget: policy.policy.budget,
          checks: { depth: plan.depth, reason: plan.reason },
        },
        ctx.llm,
      ),
    );
    const usd = estimateUsd(usage, packet.verifier.model, resolveBackend(ctx.llm));
    packet.cost = { ...usage, ...(usd !== undefined ? { usd } : {}) };
    ctx.log(`  ${branch}: ${costLine(usage, packet.verifier.model, resolveBackend(ctx.llm))}`);
    attempts.push({ branch, packet, diffKb });
  }

  const ranked = rankAttempts(attempts);
  ctx.out(opts.json ? JSON.stringify(ranked.map((r) => ({ branch: r.branch, skipped: r.skipped, packet: r.packet })), null, 2) : renderRanking(ranked, contract.title));
  return ranked;
}

export function renderRanking(ranked: Ranked[], title: string): string {
  const rows = ranked.map((r, i) => {
    if (!r.packet) return `| — | \`${r.branch}\` | skipped: ${r.skipped} | | | | |`;
    const p = r.packet;
    const proven = p.criteria.filter((c) => c.status === "proven").length;
    const outside = p.scope.outOfScope.length + p.scope.denied.length;
    return `| ${i + 1} | \`${r.branch}\` | ${p.verdict} | ${p.outcome?.decision ?? "—"} | ${proven}/${p.criteria.length} | ${p.risk.tier} | ${outside} |`;
  });
  const winner = ranked[0]?.packet ? ranked[0] : undefined;
  return [
    `## Best of ${ranked.length}: ${title}`,
    "",
    "| Rank | Branch | Verdict | Decision | Proven | Risk | Outside scope |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    winner
      ? `**Winner: \`${winner.branch}\`.** Ranked by verdict, merge decision, criteria proven, risk, scope, then the smaller diff. Run \`vouch verify\` on it before merging.`
      : "No attempt could be verified.",
  ].join("\n");
}
