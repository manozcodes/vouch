import { changedFilesFromDiff } from "@vouchdev/core";
import { getCommitPulls, getIssue, getPrDiff, getRepoLayout, searchIssues, type IssueLike } from "./github.ts";
import { Store, type BacktestCase, type CasesFile } from "./store.ts";

export interface CollectOptions {
  /** Maximum reverted PRs to collect (held PRs are added per reverted PR). */
  n: number;
  maxDiffKb: number;
  /** Held PRs must be at least this old, so they had time to be reverted. */
  minAgeDays: number;
  /** Skip PRs without a linked issue, so every contract is drafted from intent, not from implementation. */
  requireIssue?: boolean;
  /**
   * Only PRs merged on or after this date (YYYY-MM-DD), for both groups. Set it past the
   * model's training cutoff so the verifier can't simply remember which PRs were reverted.
   */
  mergedAfter?: string;
  /** Held PRs per reverted PR, each merged within `matchDays` of it (time-matched controls). Default 1. */
  heldPerReverted?: number;
  matchDays?: number;
  log?: (msg: string) => void;
}

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;

export function linkedIssues(body: string | null): number[] {
  return [...new Set([...(body ?? "").matchAll(CLOSING)].map((m) => Number(m[1])))];
}

export function revertedPrNumbers(repo: string, body: string | null, title = ""): number[] {
  const text = body ?? "";
  const r = repo.replace(/[.]/g, "\\.");
  const patterns = [
    // "Reverts owner/repo#12", "reverts #12", "reverting #12", "This reverts #12"
    new RegExp(String.raw`\brevert(?:s|ing)?\s+(?:${r})?#(\d+)\b`, "gi"),
    // "Reverts https://github.com/owner/repo/pull/12"
    new RegExp(String.raw`\brevert(?:s|ing)?\s+https://github\.com/${r}/pull/(\d+)\b`, "gi"),
  ];
  const found = patterns.flatMap((re) => [...text.matchAll(re)].map((m) => Number(m[1])));
  // GitHub's revert title for a squash-merged PR: Revert "feat: thing (#12)"
  const t = /^revert\b.*\(#(\d+)\)/i.exec(title);
  if (t) found.push(Number(t[1]));
  return [...new Set(found)];
}

/** Commit SHAs named by "This reverts commit <sha>". */
export function revertedCommitShas(body: string | null): string[] {
  return [...new Set([...(body ?? "").matchAll(/\breverts?\s+commit\s+([0-9a-f]{7,40})\b/gi)].map((m) => m[1]!))];
}

export async function collect(repo: string, opts: CollectOptions): Promise<CasesFile> {
  const log = opts.log ?? (() => {});
  const store = new Store(repo);
  const layout = await getRepoLayout(repo);

  // 1. Ground truth: PRs that a later merged PR reverted.
  const revertedBy = new Map<number, number>();
  const revertItems = new Map<number, IssueLike>();
  const since = opts.mergedAfter ? ` merged:>=${opts.mergedAfter}` : "";
  for (const q of [`repo:${repo} is:pr is:merged in:body "reverts"${since}`, `repo:${repo} is:pr is:merged in:title "revert"${since}`]) {
    for (let page = 1; page <= 3; page++) {
      const res = await searchIssues(q, { sort: "created", page });
      for (const item of res.items) revertItems.set(item.number, item);
      if (res.items.length < 100) break;
    }
  }
  for (const item of revertItems.values()) {
    const nums = revertedPrNumbers(repo, item.body, item.title);
    for (const sha of revertedCommitShas(item.body)) {
      try {
        for (const p of await getCommitPulls(repo, sha)) if (p.merged_at && p.number !== item.number) nums.push(p.number);
      } catch {
        // unknown commit (force-pushed away): skip
      }
    }
    for (const n of nums) if (n !== item.number && !revertedBy.has(n)) revertedBy.set(n, item.number);
  }
  const revertPrs = new Set(revertItems.keys());
  log(`found ${revertedBy.size} reverted PR(s) referenced by ${revertItems.size} candidate revert PR(s)`);

  const cases: BacktestCase[] = [];
  const skipped: CasesFile["skipped"] = [];
  
  const tryAdd = async (pr: IssueLike, reverted: boolean) => {
    if (!pr.pull_request?.merged_at) return skipped.push({ pr: pr.number, reason: "not merged" });
    if (opts.mergedAfter && pr.pull_request.merged_at.slice(0, 10) < opts.mergedAfter) {
      return skipped.push({ pr: pr.number, reason: `merged before ${opts.mergedAfter}` });
    }
    const diff = await getPrDiff(repo, pr.number);
    const diffBytes = Buffer.byteLength(diff);
    if (diffBytes > opts.maxDiffKb * 1024) {
      return skipped.push({ pr: pr.number, reason: `diff ${Math.round(diffBytes / 1024)}KB > ${opts.maxDiffKb}KB` });
    }
    if (diffBytes === 0) return skipped.push({ pr: pr.number, reason: "empty diff" });

    const issueNo = linkedIssues(pr.body)[0];
    let request = { title: pr.title, body: pr.body ?? "" };
    let intentSource: BacktestCase["intentSource"] = "pr";
    if (issueNo !== undefined) {
      try {
        const issue = await getIssue(repo, issueNo);
        if (!issue.pull_request) {
          request = { title: issue.title, body: issue.body ?? "" };
          intentSource = "issue";
        }
      } catch {
        // linked issue in another repo or deleted: fall back to PR text
      }
    }
    if (opts.requireIssue && intentSource !== "issue") return skipped.push({ pr: pr.number, reason: "no linked issue" });
    store.write(diff, "diffs", `${pr.number}.diff`);
    cases.push({
      pr: pr.number,
      url: pr.html_url,
      title: pr.title,
      mergedAt: pr.pull_request.merged_at,
      reverted,
      ...(reverted ? { revertedBy: revertedBy.get(pr.number) } : {}),
      intentSource,
      ...(intentSource === "issue" ? { issue: issueNo } : {}),
      request,
      diffBytes,
      changedFiles: changedFilesFromDiff(diff).length,
    });
    log(`  + #${pr.number} ${reverted ? "[reverted]" : "[held]"} intent from ${intentSource}`);
  };

  // 2. Positive class: the reverted PRs themselves.
  for (const n of revertedBy.keys()) {
    if (cases.filter((c) => c.reverted).length >= opts.n) break;
    try {
      await tryAdd(await getIssue(repo, n), true);
    } catch (e) {
      skipped.push({ pr: n, reason: (e as Error).message });
    }
  }

  // 3. Negative class: for each reverted PR, merged PRs from around the same time that close an issue,
  //    are old enough to have been reverted, and never were. Time-matching keeps the codebase era comparable.
  const perReverted = opts.heldPerReverted ?? 1;
  const matchDays = opts.matchDays ?? 60;
  const cutoff = Date.now() - opts.minAgeDays * 86_400_000;
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  for (const rc of cases.filter((c) => c.reverted)) {
    const at = Date.parse(rc.mergedAt);
    const earliest = at - matchDays * 86_400_000;
    const from = day(opts.mergedAfter ? Math.max(earliest, Date.parse(opts.mergedAfter)) : earliest);
    const to = day(Math.min(at + matchDays * 86_400_000, cutoff));
    let added = 0;
    for (let page = 1; added < perReverted && page <= 3; page++) {
      const held = await searchIssues(`repo:${repo} is:pr is:merged merged:${from}..${to} linked:issue`, { page, perPage: 30 });
      for (const pr of held.items) {
        if (added >= perReverted) break;
        if (revertedBy.has(pr.number) || revertPrs.has(pr.number) || cases.some((c) => c.pr === pr.number)) continue;
        if (/^revert\b/i.test(pr.title)) continue;
        const before = cases.length;
        try {
          await tryAdd(pr, false);
        } catch (e) {
          skipped.push({ pr: pr.number, reason: (e as Error).message });
        }
        if (cases.length > before) added++;
      }
      if (held.items.length < 30) break;
    }
    if (added < perReverted) log(`  ! only ${added} held match(es) for #${rc.pr}`);
  }

  const file: CasesFile = { repo, collectedAt: new Date().toISOString(), layout, cases, skipped };
  store.writeJson(file, "cases.json");
  return file;
}
