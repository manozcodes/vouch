import { analyzeImpact, findExistingTests, type ExistingTest, type Impact } from "@vouchdev/core";
import type { IntentContract } from "@vouchdev/spec";
import { RepoSnapshot } from "./git.ts";
import { getPrBaseSha } from "./github.ts";
import type { BacktestCase, Store } from "./store.ts";

/**
 * Context from the repository as it stood at the PR's base commit: related existing tests and
 * computed blast radius. Network: one API call (if baseSha is unknown) and a shallow git fetch.
 */
export async function baseContextFor(
  store: Store,
  c: BacktestCase,
  contract: IntentContract,
  diff: string,
  opts: { testContextKb: number; impact: boolean },
): Promise<{ tests: ExistingTest[]; terms: string[]; impact?: Impact }> {
  if (opts.testContextKb <= 0 && !opts.impact) return { tests: [], terms: [] };
  c.baseSha ??= await getPrBaseSha(store.repo, c.pr);
  const snap = new RepoSnapshot(store.repo, store.path("repo.git"));
  snap.fetch(c.baseSha);
  const { tests, terms } = findExistingTests(snap, c.baseSha, contract, diff, opts.testContextKb);
  return { tests, terms, ...(opts.impact ? { impact: analyzeImpact(snap, c.baseSha, diff) } : {}) };
}

/** Back-compat wrapper: existing tests only. */
export async function existingTestsFor(store: Store, c: BacktestCase, contract: IntentContract, diff: string, budgetKb: number) {
  const { tests, terms } = await baseContextFor(store, c, contract, diff, { testContextKb: budgetKb, impact: false });
  return { tests, terms };
}
