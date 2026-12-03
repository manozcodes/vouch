# Vouch

> Every agent change, vouched for.

A human gives the intent, any agent does the work, and Vouch proves the result so the human can own it. See [BRIEF.md](BRIEF.md) for the product.

## Packages

| Package | What it is |
|---|---|
| `packages/spec` | **Open standard.** Intent Contract + Proof Packet schemas (zod), contract file parser/serializer, deterministic scope check and verdict policy. |
| `packages/core` | Contract drafter, interviewer, independent verifier, ecosystem packs, computed impact (blast radius), repo profile, learning from signals, missing-test drafter, Proof Packet renderer. |
| `packages/cli` | **Open.** `vouch` CLI (`init`, `new`, `verify`, `check`) and the GitHub Action's logic. Bundles to one file for `npx`. |
| `action.yml` | **Open.** GitHub Action: verifies each PR and posts the Proof Packet as a comment and a check. |
| `packages/backtest` | Backtests the verifier on merged open-source PRs: does Vouch flag the PRs that were later reverted? |

An example contract is in [examples/intents/142-refund-flow.md](examples/intents/142-refund-flow.md).

## Develop

```bash
pnpm install
pnpm test        # vitest, no API calls
pnpm typecheck
pnpm build       # bundles the CLI to packages/cli/dist/vouch.mjs (no dependencies; what `npx @vouchdev/cli` runs once published)
```

## CLI

```bash
pnpm vouch init                      # create .vouch/intents/ in the repo you're in
pnpm vouch new --issue 142           # asks up to 5 questions, then drafts .vouch/intents/142-<slug>.md
pnpm vouch new --title "Partial refunds" --no-interview
pnpm vouch verify                    # checks this branch against its contract, prints a Proof Packet
pnpm vouch verify 142-refund-flow --fail-on attention --out packet.json
pnpm vouch verify --suggest-tests    # also drafts the tests for unproven criteria (one extra call)
pnpm vouch verify --write-tests      # ...and saves them as new files to review and run
pnpm vouch refine 142-refund-flow    # tidies a contract in place after showing the diff; no model calls
pnpm vouch refine --check            # CI: exit 1 if refine would change anything (never writes)
pnpm vouch check                     # validates every contract; no model calls
```

`vouch refine` is rule-based and deterministic: running it twice changes nothing the second time, so `--check` right after `--yes` passes. It fixes whitespace, capitalisation and final punctuation, globs like `src/` (which match nothing) to `src/**`, and duplicate globs. It also raises `low` risk to `medium` when the scope reaches auth, payments, billing, migrations, security or secrets. Things that need judgement are printed as notes and never rewritten: vague words such as "properly" or "should work", repeated criteria, over-long criteria, missing scope, and globs that are both allowed and denied. Formatting-only differences don't count as changes, so hand-written files are left alone unless something real changes. If they do change, the note warns that YAML comments will be dropped.

`vouch new` asks for a one-line description, then optional details over several lines (an empty line finishes). Slow steps show a live timer.

### Use your Claude plan instead of API credits

For your own local runs, add `--backend claude-code` (or set `VOUCH_BACKEND=claude-code`, which the backtest also reads). Vouch then sends each model call through the local `claude` CLI in print mode, using your Claude Pro/Max login. Usage counts against your plan's limits, not API credits.

- Needs Claude Code 2.1.280 or newer (`claude update`, or `npm i -g @anthropic-ai/claude-code@latest`) and a one-time `claude` login.
- Run it from your own terminal. Claude Code refuses to start inside another Claude Code session, and Vouch respects that.
- `ANTHROPIC_API_KEY` is removed from the child process, so the call can't silently bill API credits.
- Personal use only. Anthropic doesn't allow products to offer claude.ai login to their users, so the GitHub Action and anything you ship use API keys (`--backend api`, the default).

`verify` compares your work with the merge-base of `--base` (default: origin's default branch, else `main`). It includes uncommitted edits and new untracked files, and leaves out `.vouch/` itself. It also gives the verifier related tests from the merge-base as context. Without an argument it picks the only contract, or the one whose id or number appears in the branch name. Exit code 1 means the verdict tripped `--fail-on` (default `fail`), so it can gate CI. Each run prints its token use and approximate cost.

Before verifying, Vouch computes the change's **impact** from the repository at the merge-base, with no model call. It finds the changed declarations and how many other shipped files reference them. It also records side-effect signals: package loading fields (`type`, `exports`, `main`…), removed exports, changed named literals such as `timeout: 30 → 60`, dependency and build changes, and sensitive paths. It also flags **merge duplicates**: imports or top-level declarations the change adds that the target branch's current tip already has in the same file. That happens when two PRs each pass on their own but break the build together. The verifier treats these as facts for its risk call, and the packet shows them under **Side-effect signals** and **Used elsewhere**.

The interviewer always considers asking what existing behaviour must keep working. In the backtest, PRs were rolled back for side effects more often than for unmet criteria, which is also why the Proof Packet now leads with risk and what could break.

## Any language, framework or stack

The model-based steps (drafting contracts, the interview, verifying, drafting tests) work in any language. The deterministic checks get language knowledge from **ecosystem packs**: data, not code. That covers test files, imports, declarations, public API, manifests and the fields that change how a package loads. Built-in packs: JavaScript/TypeScript, Python, Go, Rust, Java, Kotlin, C#/.NET, Ruby, PHP, Swift, Dart/Flutter, Elixir, and infrastructure (Terraform, containers, CI). The pack is picked per file, so polyglot repositories get the right rules for each file.

For anything else, add a pack as YAML in `.vouch/packs/`. A pack with a built-in's `id` replaces it:

```yaml
# .vouch/packs/zig.yml
id: zig
name: Zig
extensions: [zig]
tests: ["**/*_test.zig"]
manifests: ["**/build.zig.zon"]
topLevel: ['^pub fn (\w+)']
```

## Learning from your team

Vouch learns per repository, only from evidence, and only with approval:

```bash
pnpm vouch feedback R2 dismiss "we ship behind feature flags"   # judge a finding from the last packet
pnpm vouch feedback AC1 confirm                                  # ids: AC1 (criterion), R1 (risk), S1 (signal), T1 (drafted test)
pnpm vouch learn                                                 # refresh the profile, propose conventions, ask to approve
pnpm vouch learn --no-propose                                    # profile and signals only, no model call
```

It learns from four signals, recorded in `.vouch/signals.jsonl`:
- reviewers confirming or dismissing findings;
- edits people make to drafted contracts before committing them;
- reverts of work done under a contract;
- whether drafted tests were kept, edited or deleted.

`vouch learn` writes `.vouch/profile.md` (the detected languages, frameworks, test layout and CI) and proposes changes to `.vouch/learned.md` (team conventions), showing the diff. Nothing takes effect until a person approves it. Without a terminal, the proposal is written to `learned.proposed.md` for review in a pull request. Approved conventions and the profile are added to every later prompt, each step getting only the conventions that apply to it. Commit `.vouch/`, except the gitignored `.cache/`, so the team and CI share what Vouch has learned.

## GitHub Action

Copy [examples/workflows/vouch.yml](examples/workflows/vouch.yml) into `.github/workflows/` and add an `ANTHROPIC_API_KEY` repository secret. On each PR the Action:

1. Verifies the PR against its contract: the one named in the `contract` input, the only one, or the one named in the branch.
2. Posts the Proof Packet as a PR comment. Re-runs update that comment instead of adding new ones. It also writes the packet to the job summary.
3. Passes or fails the check by the `fail-on` input (`fail` by default, also `attention` or `never`).

A PR without a contract gets a short note and passes, unless `require-contract: "true"`. The checkout needs `fetch-depth: 0`. The Action always uses the API: subscription login isn't allowed in CI or products. While this repository is private, only workflows in repositories with access to it can use `manozcodes/vouch@main`.

## Backtest

```bash
gh auth login                    # or export GITHUB_TOKEN; raises GitHub from 60 to 5000 requests/hour
ant auth login                   # or export ANTHROPIC_API_KEY; needed for `run`, spends API credits

pnpm backtest collect owner/repo --n 15 --require-issue   # free: GitHub only
pnpm backtest collect owner/repo --require-issue --merged-after 2026-07-01 --match-days 7   # PRs the model can't have seen
pnpm backtest run owner/repo --limit 2     # try two first and check the output
pnpm backtest run owner/repo
pnpm backtest context owner/repo           # free: preview the existing tests each verifier will see
pnpm backtest run owner/repo --reverify    # re-verify with existing tests, reusing contracts
pnpm backtest reverdict owner/repo         # free: re-apply scope + verdict rules to existing packets
pnpm backtest score owner/repo             # writes backtest-data/owner__repo/report.md
pnpm backtest pool owner/a owner/b ...     # several repos as one sample → backtest-data/pooled-report.md
pnpm backtest causes owner/a ...           # did each reverted PR's packet name the cause its revert gave?
```

`collect` finds PRs that a later PR reverted (ground truth: "broke"). It recognises "Reverts #N", PR URLs, `Revert "… (#N)"` titles and "This reverts commit <sha>". It pairs each reverted PR with held PRs merged within 60 days of it, so both groups come from the same era of the codebase. `run` drafts an Intent Contract from each linked issue, then has the verifier judge the diff. `score` compares the two groups two ways: the flag rate (lift) and a graded risk score (AUC, where 0.5 means no signal).

Use `--require-issue` for a fair comparison. Without it, PRs with no linked issue get their contract drafted from the PR text, which describes the implementation. The report warns when the two groups differ in this way.

The verifier also sees up to 24KB of related tests that already existed at the PR's base commit (`--test-context-kb`, 0 to turn off). They come from a shallow git fetch into `backtest-data/<repo>/repo.git`, which costs no API quota. Tests are picked by rare terms: the changed files' names and identifiers the contract quotes. Existing tests can prove only that old behaviour keeps working, never new behaviour, because they passed before the change.

Tests, fixtures, examples and docs that fall outside a contract's scope are listed in the packet but don't raise the verdict.

The model defaults to `claude-opus-5-5` at `high` effort. Override it with `--model` / `--effort` or `VOUCH_MODEL`.

### What the backtests found (December 2026, PRs merged after the model's training cutoff)

- **Vouch doesn't predict which PRs get reverted.** On 48 PRs from 8 repos (24 reverted, 24 held), neither the evidence gap (AUC 0.62, 95% range 0.45–0.77) nor the risk tier (0.57, 0.43–0.72) separates the groups reliably. vscode alone looked promising (0.73), but 7 other repos pooled came out at 0.51.
- **When a revert says why, the PR's own packet usually named that cause before merge.** 9 of the 24 reverts gave a concrete technical reason. The PR's own packet named it in 4 and partly in 3 (61%), while another PR's packet from the same repo named none (0%), so AUC 0.89 (0.72–1.00). Both misses were build breaks the diff alone can't show. One was a merge duplicate, which Vouch now detects deterministically.

`pnpm backtest causes` runs the second test: a blind judge per packet, plus a control packet from the same repo.

## Contract format

`.vouch/intents/<id>.md`: YAML frontmatter (`vouch`, `id`, `title`, `intent`, `risk`, `scope.allow/deny`, `limits`, `criteria[]`, `source`) followed by a markdown body for context.

## How the verdict is decided

The verifier (an LLM) gathers evidence. A fixed rule in `spec/src/packet.ts` decides the verdict, so the gate is auditable:

- **fail:** an unproven criterion on a high-risk change, or a denied path was touched
- **attention:** any unproven or weak criterion, an out-of-scope edit, the file limit exceeded, or high risk
- **pass:** every criterion proven, in scope, not high risk

The risk used is whichever is stricter: the contract's declared risk or the verifier's assessment.
