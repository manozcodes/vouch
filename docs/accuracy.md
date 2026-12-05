# How accurate is Vouch?

What we measured, what it showed, what it didn't, and how to check it yourself. Numbers are only those the backtest produced; nothing here is estimated.

## What was measured

**The sample.** 48 merged pull requests from 8 open-source repositories: grafana/grafana, angular/angular, sveltejs/kit, home-assistant/core, vercel/next.js, astral-sh/uv, cilium/cilium and microsoft/vscode. 24 were later reverted by another PR (the "broke" group); 24 held, each merged close in time to one of the reverted ones so both groups come from the same era of their codebase. Every PR had a linked issue, so each contract was drafted from what was asked, not from the implementation. All were merged after the model's training cutoff, so the model can't have remembered which ones were reverted.

**The setup.** For each PR, Vouch drafted an Intent Contract from the issue, then the verifier (claude-opus-5-5, high effort) judged the diff against it, with up to 24 KB of related tests from before the change as context. December 2026, before the merge policy, the specialist reviewers, the council, request matching and `--run` existed.

**The questions.** Can Vouch tell which PRs will be reverted? And when a revert says why, did the PR's own Proof Packet name that problem before it merged?

## What it showed

| Question | Result | Read it as |
|---|---|---|
| Does the evidence gap (criteria not proven) predict a revert? | AUC 0.62 (95% range 0.45–0.77) | Not reliably: the range includes 0.50, no signal |
| Does the risk tier predict a revert? | AUC 0.57 (95% range 0.43–0.72) | No reliable signal |
| Combined risk score | AUC 0.59 (95% range 0.43–0.75) | No reliable signal |
| microsoft/vscode alone (24 PRs) | AUC 0.67 (0.45–0.89); evidence gap alone 0.73 (0.52–0.92) | Promising, but one repo |
| The other 7 repos pooled (24 PRs) | AUC 0.51 (0.30–0.76) | No signal |
| Flag rate (attention or fail) | 100% of reverted and 100% of held | The verdict flags everything; it doesn't separate the groups |
| **When a revert stated a technical cause, did the PR's own packet name it?** | **Named in 4 and partly in 3 of 9 (61%)**; a packet from another PR in the same repo named none (0%). AUC 0.89 (0.72–1.00) | **Yes: the packet surfaces the real problem before merge far more often than chance** |

Across the 48 PRs the verifier judged 212 criteria: 16% proven, 43% weak, 42% unproven. Most merged PRs don't prove what their issue asked for with a test.

## What that means

- **Vouch is not a revert predictor.** Don't read a verdict as "this will break" or "this is safe". On this sample it flagged every PR, broken or not.
- **The packet's content is the value.** When something did go wrong for a stated technical reason, the packet had usually named it before merge: the risk to check, the behaviour to test. That's what a reviewer reads in the first 30 seconds.
- **Both misses among the stated causes were build breaks** that the diff alone can't show. One was a merge duplicate, which Vouch now detects without a model; `vouch verify --run` now runs the build and tests for real.

## Not measured yet

Everything built after this backtest: the merge policy's auto/sample/needs-you decisions, the specialist reviewers, the council, the request match, computed manifest facts, and `--run` (named checks and deliberate bugs). The ledger now measures the first of these on every repository that uses the GitHub Action: `vouch ledger` shows how often its "may merge" decisions held up, per agent and per checking setup. A re-run of this backtest with the current Vouch is planned before the launch write-up.

## Check it yourself

You need `gh` (or `GITHUB_TOKEN`) and Anthropic access (`ANTHROPIC_API_KEY`, `ant auth login`, or `--backend claude-code` on your own plan). `collect`, `context`, `score`, `pool` and `reverdict` are free; `run` and `causes` make model calls, so try `--limit 2` first.

```bash
# Per repository: PRs merged after your model's training cutoff, each with a linked issue
pnpm backtest collect owner/repo --require-issue --merged-after YYYY-MM-DD --match-days 7
pnpm backtest run owner/repo
pnpm backtest score owner/repo

# All repositories as one sample, then the cause test
pnpm backtest pool grafana/grafana angular/angular sveltejs/kit home-assistant/core vercel/next.js astral-sh/uv cilium/cilium microsoft/vscode
pnpm backtest causes grafana/grafana angular/angular sveltejs/kit home-assistant/core vercel/next.js astral-sh/uv cilium/cilium microsoft/vscode
```

Reports go to `backtest-data/` (`pooled-report.md`, `causes-report.md`, and one per repository), each listing every PR, its packet's verdict and score, and the revert that broke it. Results vary between runs: models aren't deterministic, and new PRs keep merging. See the README's Backtest section for every option.
