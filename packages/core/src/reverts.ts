/**
 * Recognising revert commits and PRs from their text, as GitHub and people write them.
 * Shared by the backtest (which PRs were reverted) and the ledger (was a merged PR reverted).
 */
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
