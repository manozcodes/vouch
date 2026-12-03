# Vouch

> Every agent change, vouched for.

A human gives the intent, any agent does the work, and Vouch proves the result so the human can own it. See [BRIEF.md](BRIEF.md) for the product.

## Packages

| Package | What it is |
|---|---|
| `packages/spec` | **Open standard.** Intent Contract + Proof Packet schemas (zod), contract file parser/serializer, deterministic scope check and verdict policy. |
| `packages/core` | Contract drafter and independent verifier (Claude, structured outputs), diff helpers, Proof Packet markdown renderer. |
| `packages/cli` | **Open.** `vouch` CLI: `init`, `new` (interviewer → contract file), `verify` (local Proof Packet), `check`. |
| `packages/backtest` | Backtests the verifier on merged open-source PRs: does Vouch flag the PRs that were later reverted? |

An example contract is in [examples/intents/142-refund-flow.md](examples/intents/142-refund-flow.md).

## Develop

```bash
pnpm install
pnpm test        # vitest, no API calls
pnpm typecheck
```

## CLI

```bash
pnpm vouch init                      # create .vouch/intents/ in the repo you're in
pnpm vouch new --issue 142           # asks up to 5 questions, then drafts .vouch/intents/142-<slug>.md
pnpm vouch new --title "Partial refunds" --no-interview
pnpm vouch verify                    # checks this branch against its contract, prints a Proof Packet
pnpm vouch verify 142-refund-flow --fail-on attention --out packet.json
pnpm vouch check                     # validates every contract; no model calls
```

### Use your Claude plan instead of API credits

For your own local runs, add `--backend claude-code` (or set `VOUCH_BACKEND=claude-code`, which the backtest also reads). Vouch then sends each model call through the local `claude` CLI in print mode, using your Claude Pro/Max login. Usage counts against your plan's limits, not API credits.

- Needs Claude Code 2.1.280 or newer (`claude update`, or `npm i -g @anthropic-ai/claude-code@latest`) and a one-time `claude` login.
- Run it from your own terminal. Claude Code refuses to start inside another Claude Code session, and Vouch respects that.
- `ANTHROPIC_API_KEY` is removed from the child process, so the call can't silently bill API credits.
- Personal use only. Anthropic doesn't allow products to offer claude.ai login to their users, so the GitHub Action and anything you ship use API keys (`--backend api`, the default).

`verify` compares your work with the merge-base of `--base` (default: origin's default branch, else `main`). It includes uncommitted edits and new untracked files, and leaves out `.vouch/` itself. It also gives the verifier related tests from the merge-base as context. Without an argument it picks the only contract, or the one whose id or number appears in the branch name. Exit code 1 means the verdict tripped `--fail-on` (default `fail`), so it can gate CI. Each run prints its token use and approximate cost.

The interviewer always considers asking what existing behaviour must keep working. In the backtest, PRs were rolled back for side effects more often than for unmet criteria, which is also why the Proof Packet now leads with risk and what could break.

## Backtest

```bash
gh auth login                    # or export GITHUB_TOKEN; raises GitHub from 60 to 5000 requests/hour
ant auth login                   # or export ANTHROPIC_API_KEY; needed for `run`, spends API credits

pnpm backtest collect owner/repo --n 15 --require-issue   # free: GitHub only
pnpm backtest run owner/repo --limit 2     # try two first and check the output
pnpm backtest run owner/repo
pnpm backtest context owner/repo           # free: preview the existing tests each verifier will see
pnpm backtest run owner/repo --reverify    # re-verify with existing tests, reusing contracts
pnpm backtest reverdict owner/repo         # free: re-apply scope + verdict rules to existing packets
pnpm backtest score owner/repo             # writes backtest-data/owner__repo/report.md
```

`collect` finds PRs that a later PR reverted (ground truth: "broke"). It recognises "Reverts #N", PR URLs, `Revert "… (#N)"` titles and "This reverts commit <sha>". It pairs each reverted PR with held PRs merged within 60 days of it, so both groups come from the same era of the codebase. `run` drafts an Intent Contract from each linked issue, then has the verifier judge the diff. `score` compares the two groups two ways: the flag rate (lift) and a graded risk score (AUC, where 0.5 means no signal).

Use `--require-issue` for a fair comparison. Without it, PRs with no linked issue get their contract drafted from the PR text, which describes the implementation. The report warns when the two groups differ in this way.

The verifier also sees up to 24KB of related tests that already existed at the PR's base commit (`--test-context-kb`, 0 to turn off). They come from a shallow git fetch into `backtest-data/<repo>/repo.git`, which costs no API quota. Tests are picked by rare terms: the changed files' names and identifiers the contract quotes. Existing tests can prove only that old behaviour keeps working, never new behaviour, because they passed before the change.

Tests, fixtures, examples and docs that fall outside a contract's scope are listed in the packet but don't raise the verdict.

The model defaults to `claude-opus-5-5` at `high` effort. Override it with `--model` / `--effort` or `VOUCH_MODEL`.

## Contract format

`.vouch/intents/<id>.md`: YAML frontmatter (`vouch`, `id`, `title`, `intent`, `risk`, `scope.allow/deny`, `limits`, `criteria[]`, `source`) followed by a markdown body for context.

## How the verdict is decided

The verifier (an LLM) gathers evidence. A fixed rule in `spec/src/packet.ts` decides the verdict, so the gate is auditable:

- **fail:** an unproven criterion on a high-risk change, or a denied path was touched
- **attention:** any unproven or weak criterion, an out-of-scope edit, the file limit exceeded, or high risk
- **pass:** every criterion proven, in scope, not high risk

The risk used is whichever is stricter: the contract's declared risk or the verifier's assessment.
