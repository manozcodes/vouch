import { findExistingTests, type ExistingTest } from "@vouchdev/core";
import type { IntentContract } from "@vouchdev/spec";
import { RepoSnapshot } from "./git.ts";
import { getPrBaseSha } from "./github.ts";
import type { BacktestCase, Store } from "./store.ts";

/** Related tests as they stood at the PR's base commit. Network: one API call (if baseSha unknown) + a shallow git fetch. */
export async function existingTestsFor(
  store: Store,
  c: BacktestCase,
  contract: IntentContract,
  diff: string,
  budgetKb: number,
): Promise<{ tests: ExistingTest[]; terms: string[] }> {
  if (budgetKb <= 0) return { tests: [], terms: [] };
  c.baseSha ??= await getPrBaseSha(store.repo, c.pr);
  const snap = new RepoSnapshot(store.repo, store.path("repo.git"));
  snap.fetch(c.baseSha);
  return findExistingTests(snap, c.baseSha, contract, diff, budgetKb);
}
