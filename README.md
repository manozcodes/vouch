# Vouch

[![CI](https://github.com/manozcodes/vouch/actions/workflows/ci.yml/badge.svg)](https://github.com/manozcodes/vouch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

> Every agent change, vouched for.

You write down what a change should do (an **Intent Contract**). You or any agent does the work. Vouch checks the result against the contract and gives you a **Proof Packet**: which criteria are proven by tests, what could break, and what's out of scope, so you can sign off in a minute.

Vouch works with any language or stack, runs locally or as a GitHub Action, and learns your team's conventions over time (only with your approval). Use it however you build: on your own with one agent, with the agent's Stop hook, through MCP, on every PR, or across many agents at once. [How Vouch works](docs/how-vouch-works.md) explains the design and how to bend it; [Workflows](docs/workflows.md) has a recipe for each setup.

## See it

```console
$ npm install -g @vouchdev/cli
$ vouch init
Created: .vouch/intents/, .vouch/README.md, .vouch/policy.yml, .vouch/.gitignore
$ vouch new --title "Let support refund single items"     # a few questions, then the contract
$ vouch verify                                             # after you or your agent did the work
```

The packet leads with the decision and why, and folds the rest:

```text
🔴 Needs you — Run Vouch on Vouch's own pull requests
⚠️ Needs attention · High risk · 3/3 criteria proven · 4 files
What was asked: ✅ matches the original request
▸ What could break   ▸ Criteria   ▸ Scope   ▸ Specialist reviews (security, side effects ×3 seats, test strength)
```

That's a real one: Vouch checking its own pull request, [in full on PR #3](https://github.com/manozcodes/vouch/pull/3#issuecomment-7418024191). [What we learned building and testing it](docs/launch-post.md).

## Quick start

**You need:** Node.js 20+ (22+ to work on Vouch itself), git, and one way to reach Claude:

| Option | Costs | Set up |
|---|---|---|
| Anthropic API key | API credits | `export ANTHROPIC_API_KEY=…` from [console.anthropic.com](https://console.anthropic.com) |
| `ant` CLI login | API credits | `ant auth login` |
| Your Claude Pro/Max plan | your plan's limits | Claude Code 2.1.280+ and `claude` logged in; then use `--backend claude-code` |

**1. Install.**

```bash
npm install -g @vouchdev/cli
```

That's the whole install. To work on Vouch itself, install from source instead:

```bash
git clone https://github.com/manozcodes/vouch.git
cd vouch
corepack enable          # gives you the pinned pnpm version
pnpm run setup           # install, build, and put `vouch` on your PATH
```

**2. Check everything is ready.**

```bash
vouch doctor
```

It checks Node, git, GitHub login, your Claude access and the current repository, and prints the exact fix for anything missing. It makes no model calls.

**3. Use it on your own project.**

```bash
cd ~/code/your-project
vouch init                                  # creates .vouch/ (add --action for a GitHub workflow)
vouch new --title "Let support refund single items"
#   …answer a few questions, review .vouch/intents/<id>.md…
#   …do the work, or have an agent do it…
vouch verify                                # Proof Packet for your branch, uncommitted work included
git add .vouch && git commit -m "Add Vouch contract"
```

**Staying up to date:** run `pnpm run update` in the `vouch` folder (`git pull`, install, rebuild). The `vouch` command is a link to your checkout, so you never need to reinstall it. `pnpm run unsetup` removes the command.

`ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `VOUCH_MODEL` and `VOUCH_BACKEND` can go in a `.env` file in the folder you run Vouch from (see [.env.example](.env.example)); variables already set in your shell always win. Nothing else is read from `.env`: a repository you clone could otherwise redirect your API key (`ANTHROPIC_BASE_URL`) or swap the program Vouch runs (`VOUCH_CLAUDE_BIN`). Set those in your shell.

### Troubleshooting

| Problem | Fix |
|---|---|
| `vouch: command not found` after setup | npm's global bin isn't on your PATH: add `$(npm config get prefix)/bin` to it, or use nvm (which handles this) |
| `EACCES` during `pnpm run setup` | Your npm global folder needs sudo. Use nvm, or run `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to PATH |
| `corepack: command not found` | `npm install -g corepack`, then `corepack enable` |
| `pnpm setup` did something else | That's pnpm's built-in command; use `pnpm run setup` |
| "No working Anthropic credentials" | Set `ANTHROPIC_API_KEY`, run `ant auth login`, or use `--backend claude-code`. `vouch doctor` shows which is missing |
| "credit balance is too low" | Add credits in the Anthropic Console (Billing), or use your Claude plan: `--backend claude-code` |
| "can't run inside a Claude Code session" | The Claude-plan backend can't start inside Claude Code; run from a normal terminal or use `--backend api` |
| "Could not find a base branch" | Pass `--base <branch>` to `vouch verify`, or run `git remote set-head origin --auto` |
| Something else | Run `vouch doctor` and include its output when you ask |

## Packages

| Package | What it is |
|---|---|
| `packages/spec` | **Open standard.** Intent Contract + Proof Packet schemas (zod), contract file parser/serializer, deterministic scope check and verdict policy. |
| `packages/core` | Contract drafter, interviewer, independent verifier, ecosystem packs, computed impact (blast radius), repo profile, learning from signals, missing-test drafter, Proof Packet renderer. |
| `packages/cli` | **Open.** `vouch` CLI, the MCP server for coding agents (`vouch mcp`), and the GitHub Action's logic. Bundles to one dependency-free file. |
| `action.yml` | **Open.** GitHub Action: verifies each PR and posts the Proof Packet as a comment and a check. |
| `packages/backtest` | Backtests the verifier on merged open-source PRs. |

An example contract is in [examples/intents/142-refund-flow.md](examples/intents/142-refund-flow.md). To work on Vouch itself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## CLI

Run these inside the project you want to check. Inside the vouch repo itself, prefix them with `pnpm` (`pnpm vouch …`) to run the source directly.

```bash
vouch doctor                         # is this machine and repo ready? (no model calls)
vouch doctor --backend claude-code   # check the setup for that backend instead of VOUCH_BACKEND's
vouch init [--action]                # create .vouch/ here; --action adds .github/workflows/vouch.yml
vouch new --issue 142                # asks up to 5 questions, then drafts .vouch/intents/142-<slug>.md
vouch new --title "Partial refunds" --no-interview
vouch verify                         # checks this branch against its contract, prints a Proof Packet
vouch verify 142-refund-flow --fail-on attention --out packet.json
vouch verify --suggest-tests         # also drafts the tests for unproven criteria (one extra call)
vouch verify --write-tests           # ...and saves them as new files to review and run
vouch verify --recheck               # after fixing findings: re-run only the reviewers that blocked last time
vouch verify --run                   # also run the contract's checks and test the tests with deliberate bugs
vouch run 142-refund-flow            # your agent builds it in its own worktree; Vouch verifies and sends findings back to fix
vouch run status [id]                # what each run did, step by step (verify, run and the Stop hook all record runs)
vouch rank 142-refund-flow try-a try-b try-c   # best of N: verify several attempts at one contract, rank them
vouch refine 142-refund-flow         # tidies a contract in place after showing the diff; no model calls
vouch refine --check                 # CI: exit 1 if refine would change anything (never writes)
vouch check                          # validates every contract; no model calls
vouch feedback R2 dismiss "why"      # tell Vouch a finding was wrong (or confirm it was right)
vouch learn                          # refresh the repo profile and propose team conventions
vouch ledger                         # how the merge policy's decisions turned out (from the vouch-ledger branch)
vouch mcp                            # run as an MCP server for coding agents (see below)
vouch hook install                   # make Claude Code's and Cursor's Stop hook run Vouch, and add the Vouch skill
```

`vouch refine` is rule-based and deterministic: running it twice changes nothing the second time, so `--check` right after `--yes` passes. It fixes whitespace, capitalisation and final punctuation, globs like `src/` (which match nothing) to `src/**`, and duplicate globs. It also raises `low` risk to `medium` when the scope reaches auth, payments, billing, migrations, security or secrets. Things that need judgement are printed as notes and never rewritten: vague words such as "properly" or "should work", repeated criteria, over-long criteria, missing scope, and globs that are both allowed and denied. Formatting-only differences don't count as changes, so hand-written files are left alone unless something real changes. If they do change, the note warns that YAML comments will be dropped.

`vouch <command> --help` shows just that command's options. A mistyped command or option gets a suggestion (`vouch verfy` → did you mean `vouch verify`?) instead of the whole help. An option the command does not use (say `vouch new --fail-on never`) is not silently dropped: Vouch prints a note saying which command it is for. A bad value (`--effort hgih`, `--backend claud`, `--max-diff-kb big`) stops the run before any model call, with exit code 2 and the value you probably meant.

Tab completion: add `eval "$(vouch completion bash)"` to `~/.bashrc` or `eval "$(vouch completion zsh)"` to `~/.zshrc`; for fish, run `vouch completion fish > ~/.config/fish/completions/vouch.fish`. It completes commands, each command's own options, the values `--fail-on`, `--effort` and `--backend` accept, contract ids from `.vouch/intents` (for `verify`, `refine`, `rank` and `--contract`) and branch names for `rank`. A mistyped contract id gets a "Did you mean" suggestion. The script is built from the same lists the parser uses, so it stays in step with the CLI.

`vouch new` asks for a one-line description, then optional details over several lines (an empty line finishes). Slow steps show a live timer.

### Use your Claude plan instead of API credits

For your own local runs, add `--backend claude-code` (or set `VOUCH_BACKEND=claude-code`, which the backtest also reads). Vouch then sends each model call through the local `claude` CLI in print mode, using your Claude Pro/Max login. Usage counts against your plan's limits, not API credits.

- Needs Claude Code 2.1.280 or newer (`claude update`, or `npm i -g @anthropic-ai/claude-code@latest`) and a one-time `claude` login.
- Run it from your own terminal. Claude Code refuses to start inside another Claude Code session, and Vouch respects that.
- `ANTHROPIC_API_KEY` is removed from the child process, so the call can't silently bill API credits.
- Your own plan, for your own work. Anthropic doesn't allow products to offer claude.ai login to their users or to route requests through other people's plans, so Vouch never does: each person brings their own login or token. Anything you ship to others uses API keys (`--backend api`, the default).

`verify` judges your work against the contract **as the target branch has it**. If your change also edits the contract, the edit is shown and flagged rather than applied, so a change (or an agent) can't loosen its own rules. The same goes for approved conventions, the profile and packs. Pass `--test-results <junit.xml or folder>` from your test run, and failed or skipped tests stop counting as proof. Diffs over `--max-diff-kb` (default 300) are refused before any model call.

`verify` compares your work with the merge-base of `--base` (default: origin's default branch, else `main`). It includes uncommitted edits and new untracked files, and leaves out `.vouch/` itself. It also gives the verifier related tests from the merge-base as context. Without an argument it picks the only contract, or the one whose id or number appears in the branch name. Exit code 1 means the verdict tripped `--fail-on` (default `fail`), so it can gate CI. Each run prints its token use and approximate cost.

Before verifying, Vouch computes the change's **impact** from the repository at the merge-base, with no model call. It finds the changed declarations and how many other shipped files reference them. It also records side-effect signals: package loading fields (`type`, `exports`, `main`…), removed exports, changed named literals such as `timeout: 30 → 60`, dependency and build changes, and sensitive paths. It also flags **merge duplicates**: imports or top-level declarations the change adds that the target branch's current tip already has in the same file. That happens when two PRs each pass on their own but break the build together. The verifier treats these as facts for its risk call, and the packet shows them under **Side-effect signals** and **Used elsewhere**.

The interviewer always considers asking what existing behaviour must keep working. In the backtest, PRs were rolled back for side effects more often than for unmet criteria, which is also why *What could break* is the first section of the Proof Packet.

## Use Vouch from your coding agent (MCP)

`vouch mcp` runs Vouch as an [MCP](https://modelcontextprotocol.io) server, so a coding agent (Claude Code, Cursor, VS Code Copilot, or any MCP client) works *against* your contract. It reads the contract before starting, checks its scope while it works, and asks for an independent Proof Packet when it thinks it's done. The agent never grades its own work: verification is a separate model call that sees the diff and the tests, not the agent's own claims.

**Connect it** (run in your project, after `pnpm run setup` has put `vouch` on your PATH):

```bash
# Claude Code — shared with your team through .mcp.json
claude mcp add --scope project vouch -- vouch mcp
```

```jsonc
// Cursor: .cursor/mcp.json
{ "mcpServers": { "vouch": { "command": "vouch", "args": ["mcp"] } } }
```

```jsonc
// VS Code: .vscode/mcp.json
{ "servers": { "vouch": { "type": "stdio", "command": "vouch", "args": ["mcp"] } } }
```

**What the agent gets:**

| Tool | What it does | Model call |
|---|---|---|
| `vouch_list_contracts` | The Intent Contracts in this repo | no |
| `vouch_get_contract` | Intent, criteria, allowed and denied paths, the repo's stack and approved conventions | no |
| `vouch_check_scope` | Is the work so far in scope? Side-effect signals, including merge duplicates with the target branch | no |
| `vouch_verify` | The Proof Packet as text and structured data (verdict, criteria, risks), optionally with drafts of missing tests | yes |
| `vouch_draft_contract` | Drafts a contract from your request; saves it only when asked, after you approve | yes |
| `vouch_doctor` | Setup check, for when a tool reports a setup problem | no |

It also provides resources (`vouch://contracts/{id}`, `vouch://profile`, `vouch://conventions`) and an **`implement_contract`** prompt that walks the agent through the loop: read the contract, implement within scope with a test per criterion, check scope, verify, fix gaps, and hand you the packet.

**Model access inside an agent:** `vouch_verify` and `vouch_draft_contract` use the Anthropic API, through `ANTHROPIC_API_KEY`, a `.env` file in the project, or `ant auth login`. The Claude-plan backend can't run inside Claude Code, which refuses to nest. If a tool reports a setup problem, the agent can call `vouch_doctor`.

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
vouch feedback R2 dismiss "we ship behind feature flags"   # judge a finding from the last packet
vouch feedback AC1 confirm                                  # ids: AC1 (criterion), R1 (risk), S1 (signal), T1 (drafted test)
vouch learn                                                 # refresh the profile, propose conventions, ask to approve
vouch learn --no-propose                                    # profile and signals only, no model call
```

It learns from four signals, recorded in `.vouch/signals.jsonl`:
- reviewers confirming or dismissing findings;
- edits people make to drafted contracts before committing them;
- reverts of work done under a contract;
- whether drafted tests were kept, edited or deleted.

Approved conventions take effect once `learned.md` is merged into your base branch: a change can never add rules for its own review. `vouch learn` shows who recorded the evidence behind a proposal, and warns when one person supplied most of it.

`vouch learn` writes `.vouch/profile.md` (the detected languages, frameworks, test layout and CI) and proposes changes to `.vouch/learned.md` (team conventions), showing the diff. Nothing takes effect until a person approves it. Without a terminal, the proposal is written to `learned.proposed.md` for review in a pull request. Approved conventions and the profile are added to every later prompt, each step getting only the conventions that apply to it. Commit `.vouch/`, except the gitignored `.cache/` and `runs/`, so the team and CI share what Vouch has learned.

## GitHub Action

Run `vouch init --action` in your project (or copy [examples/workflows/vouch.yml](examples/workflows/vouch.yml) into `.github/workflows/`), then add an `ANTHROPIC_API_KEY` repository secret. On each PR the Action:

1. Verifies the PR against its contract: the one named in the `contract` input, the only one, or the one named in the branch.
2. Posts the Proof Packet as a PR comment. Re-runs update that comment instead of adding new ones. It also writes the packet to the job summary.
3. Sets the check by the [merge policy](#merge-policy-when-may-an-agents-pr-merge-on-its-own): in shadow mode (the default) the check always passes and the comment says what Vouch would decide; in live mode it fails *needs-you* until a member approves. The `fail-on` input only applies when there's no policy decision. Locally, `vouch verify --fail-on` still gates on the verdict.

A PR in a repository with no contracts gets a short note and passes, unless `require-contract: "true"`. A PR that names no contract in a repository that has several (a docs or typo fix, say) follows the merge policy: in shadow mode it passes, and the comment lists the contracts and how to name one in the branch; in live mode it needs a person's approval, so renaming a branch never skips review. A contract named in the `contract` input that doesn't exist fails. Other inputs:
- `new-contract: review` (default): a contract that only exists in the PR raises the verdict to *attention* until it's reviewed and merged.
- `test-results`: JUnit XML from an earlier test step, so failing tests count against the change.
- `max-diff-kb`: skip huge PRs.
- `comment-author`: if you pass your own token.

The example workflow cancels an outdated run when you push again. The checkout needs `fetch-depth: 0`.

**Using your Claude plan instead of an API key.** In a repository you own, you can run the verifier on your own Claude Pro, Max, Ultra, Team or Enterprise plan. Run `claude setup-token` once (it prints a token that lasts a year), store the token as a `CLAUDE_CODE_OAUTH_TOKEN` repository secret, and pass `claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}` instead of `anthropic-api-key`. The Action then installs Claude Code and runs it on your plan; usage counts against your plan's limits, and an API key, if also given, is ignored. The token is tied to your subscription, so for team or shared repositories use an API key ([Claude Code docs](https://code.claude.com/docs/en/github-actions)).

`uses: manozcodes/vouch@main` works in any repository. To stay on a released version instead of the latest `main`, use a tag, for example `manozcodes/vouch@v0.6.0`.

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

The full write-up, with what was and wasn't measured and how to reproduce it, is in [docs/accuracy.md](docs/accuracy.md).

- **Vouch doesn't predict which PRs get reverted.** On 48 PRs from 8 repos (24 reverted, 24 held), neither the evidence gap (AUC 0.62, 95% range 0.45–0.77) nor the risk tier (0.57, 0.43–0.72) separates the groups reliably. vscode alone looked promising (0.73), but 7 other repos pooled came out at 0.51.
- **When a revert says why, the PR's own packet usually named that cause before merge.** 9 of the 24 reverts gave a concrete technical reason. The PR's own packet named it in 4 and partly in 3 (61%), while another PR's packet from the same repo named none (0%), so AUC 0.89 (0.72–1.00). Both misses were build breaks the diff alone can't show. One was a merge duplicate, which Vouch now detects deterministically.

`pnpm backtest causes` runs the second test: a blind judge per packet, plus a control packet from the same repo.

## Run checks, and test the tests: `vouch verify --run`

A model reading the code can be fooled; running it can't. With `--run`, Vouch runs real commands and adds the results to the Proof Packet as facts:

- **Named checks.** `.vouch/policy.yml` defines commands under `checks:` (`test: npm test`, `smoke: ./scripts/smoke.sh`, each with a `timeoutSec`). A contract lists the ones that prove its work: `checks: [test, smoke]`. A check that fails or times out needs a person, and the verifier sees the end of its output.
- **Deliberate bugs.** With `mutation.test` set to one of those checks, Vouch makes small bugs in the lines the change added to shipped code, one at a time: `<` to `>=`, `&&` to `||`, `true` to `false`, `+` to `-`, a number plus one. It runs the tests against each one and always puts the file back, even after Ctrl+C or a crash (the next run restores it). A bug the tests don't catch means they don't really check that code: the verifier is told which ones, and the change can't be *auto*. At most `maxMutants` bugs (20) within `timeBudgetSec` (300), changed lines only, so it stays quick. Comments, imports and operators without spaces around them (arrows, generics) are left alone. If the tests already fail, no bugs are tried.

When the policy's test check passes, that also counts as the tests having run, so a fully proven, low-risk change can be *auto* without separate CI results. The commands come from the target branch's policy, so a PR can't change what runs. `--run` runs your repository's code: use it where you trust that code. In the GitHub Action it's off unless you set `run-checks: "true"` (and install dependencies in an earlier step). Agents can ask for it through MCP (`run: true` on `vouch_verify`).

## Stop hook: the agent can't say "done" until Vouch agrees

`vouch hook install` (both agents) or `vouch hook install --agent claude-code|cursor` wires Vouch into the coding agent's Stop hook and adds guidance for the agent:

| Agent | What it adds |
|---|---|
| Claude Code | a `Stop` hook in `.claude/settings.json` (your other settings and hooks are kept) and the skill `.claude/skills/vouch/SKILL.md` |
| Cursor | a `stop` hook in `.cursor/hooks.json` and the rule `.cursor/rules/vouch.mdc` |

When the agent finishes, the hook runs `vouch verify` on its change. If the change isn't vouched for, the agent gets the open findings as its next task (unproven criteria, files outside scope, blocking review findings) and keeps working. The rules:

- **At most 3 rounds** per session, then the agent may stop and the hook says what's unresolved. Later rounds use `--recheck`.
- **Only when the diff changed** since the last check: an unchanged change is never checked (or billed) twice.
- **No contract:** one nudge per session, never a block. Several contracts and none named in the branch: it says to put the id in the branch name.
- **Errors never trap the agent:** missing credentials or a network failure become a note, and the agent may stop.

The hook calls a model. Inside Claude Code it needs the API backend (`ANTHROPIC_API_KEY`): Claude Code sets `CLAUDECODE=1` for hooks, and Vouch's Claude-plan backend won't start a nested Claude Code session. Cursor support follows Cursor's hooks format as documented at the time of writing (`followup_message` to continue the agent); it hasn't been tested in Cursor itself yet. Commit the files to share them with your team.

## `vouch run`: one contract, one agent, start to merge decision

`vouch run <contract>` drives the whole loop for you, one step after another:

1. **contract**: checks the contract and the base branch.
2. **worktree**: makes a git worktree on a new branch (`vouch/<contract>-<id>`) next to your repository, in `<repo>-runs/`, so the agent never touches your checkout. `--in-place` works in this checkout instead.
3. **build**: hands the contract to your coding agent's own CLI, non-interactively, with the prompt on stdin.
4. **verify**: `vouch verify --run` on the result.
5. **fix**: if it isn't vouched for, the open findings go back to the agent, then a `--recheck`. Up to `maxFixRounds` (3) times, and it stops early if the agent changes nothing.
6. **decision**: it stops at the merge decision and prints the packet. Vouch never commits, pushes or merges: you review the worktree and open the PR.

Which agent runs comes from `run:` in `.vouch/policy.yml`, read from the target branch like the rest of the policy:

```yaml
run:
  agent: claude-code   # claude-code (claude -p), codex (codex exec), or command
  # command: ./scripts/agent.sh   # agent: command; the prompt is on stdin and in $VOUCH_PROMPT_FILE
  timeoutSec: 1800     # per agent call
  maxFixRounds: 3
```

Claude Code runs with `--permission-mode acceptEdits`: it can edit files, and anything else follows your own Claude Code permissions. For more control, point `agent: command` at your own script. Run `vouch run` from your own terminal or CI, not from inside Claude Code (it won't start a nested session). Ctrl+C stops the agent and records the run as stopped.

Every run is a folder of plain files in `.vouch/runs/<id>/`: `run.json` (steps, status, verdict), `events.jsonl` (what happened, in order), each prompt and the agent's output, and every Proof Packet (`packet-1.json`, `packet-1.md`, …). `vouch verify` and the Stop hook record their runs there too, and `--recheck` and `vouch feedback` read the last packet from there. `vouch run status` lists the recent runs; `vouch run status <id>` (or `latest`) shows one step by step. The folder ignores itself in git. Hook sessions are forgotten after a week and plain verify runs after the newest 50; pipeline runs stay until you delete them (`git worktree remove <path>` removes the worktree).

## Lane checks

Parallel agents work best in lanes that don't overlap. On each PR the Action compares the change with the repository's other open PRs (the 30 most recently updated) and reports, as facts the verifier sees and the packet shows under *What could break*: files another open PR also changes (overlapping edits from parallel work fail more often), and other open PRs working on the same contract (if its steps depend on each other, one agent working in order beats several in parallel). These are warnings, never a gate. If the comparison fails, the PR is still verified.

## Best of N: `vouch rank`

When several agents (or one agent several times) attempt the same contract on separate branches or worktrees, `vouch rank <contract> <branch> <branch> …` verifies each attempt the same way, against the same contract from the target branch, and ranks them: verdict first, then the merge decision, criteria proven, criteria weakly proven, risk, files outside scope, and finally the smaller diff. Picking the best of N attempts works far better with an automatic check than by eye; this makes Vouch that check. Branches with no changes, or that don't exist, are listed as skipped. Then run `vouch verify` on the winner before merging.

## Contract format

`.vouch/intents/<id>.md`: YAML frontmatter (`vouch`, `id`, `title`, `intent`, `risk`, `scope.allow/deny`, `limits`, `criteria[]`, `source`, `request`, `review`) followed by a markdown body for context.

`lanes` (optional, two or more) splits the work into parts with their own files and criteria, so parallel agents or people can each take one: `lanes: [{ id: frontend, allow: [web/**], criteria: [AC1] }, …]`. The packet then reports each lane, and a changed file outside every lane, or one several lanes claim, needs a person. `vouch check` warns when lanes overlap on files that already exist, before any work starts. Agents see their lanes through `vouch_get_contract`.

`request` keeps the person's own words, exactly as they asked (with their answers to `vouch new`'s questions). Criteria are a paraphrase, and paraphrases lose detail, so the verifier also checks the change against the request itself and the packet says whether it *matches*, *partly matches* or *diverges* (a divergence needs a person). Coding agents get the words through `vouch_get_contract` too. Editing the request in a PR is flagged like any other contract edit.

## How the verdict is decided

The verifier (an LLM) gathers evidence. A fixed rule in `spec/src/packet.ts` decides the verdict, so the gate is auditable:

- **fail:** an unproven criterion on a high-risk change, or a denied path was touched
- **attention:** any unproven or weak criterion, an out-of-scope edit, the file limit exceeded, or high risk
- **pass:** every criterion proven, in scope, not high risk

The risk used is whichever is stricter: the contract's declared risk or the verifier's assessment.

## Merge policy: when may an agent's PR merge on its own?

The verdict says whether the change does what its contract asks. The **merge policy** (`.vouch/policy.yml`, created by `vouch init`) decides what happens next. Every Proof Packet leads with one of three outcomes:

| Outcome | When |
|---|---|
| 🟢 **auto** | Verdict *pass*, low risk, CI test results given (`test-results`), and no rule below fires. May merge without a person. |
| 🟡 **sample** | Verdict *pass* with medium risk, or no CI test results. May merge; a person looks at a sample afterwards. |
| 🔴 **needs-you** | Any other verdict, high risk, a contract that is new or edited in the PR, or a rule fires. A person approves first. |

Rules that always need a person: `migrations`, `auth`, `payments`, `secrets`, `ci`, `dependencies`, `vouch-config`, `removed-exports`, and `blast-radius` (changed code used by more than `needsPerson.blastRadius` other files, default 10). Add your own globs under `needsPerson.paths`. A built-in rule can only be turned off with an `override:` entry and a reason, and every packet shows it. A contract can ask for more review (`review: always` or `review: sample`), never less.

**Vouch never merges anything.** It starts in `mode: shadow`, where the comment only says what it *would* decide and the check always passes, so trying Vouch never blocks a PR. In `mode: live`, the Action's check fails on *needs-you* until a member approves the PR's latest commit (bots don't count; a new push needs a new approval). The approval re-check runs on `pull_request_review` with no model call. To let *auto* and *sample* PRs merge on their own, make the Vouch check required instead of requiring approvals, and turn on GitHub auto-merge (or have your agent run `gh pr merge --auto`).

The policy is read from the target branch, so a PR that edits it is judged by the old one, and the edit itself needs a person.

**How much checking a change gets.** Every change gets the verifier. Specialist reviewers run on top of it, each read-only with one job: **security** (exploitable or leaking changes; a blocking finding needs a person), **side-effects** (what else could break; the strictest risk call wins) and **test-strength** (challenges each "proven" claim; a test that wouldn't fail if the criterion broke downgrades it to weak). Which ones run is set per risk in `policy.yml` under `verification:`. By default low- and medium-risk changes get the verifier alone, and high-risk changes, or any diff over 100 KB, get all three. Distinct roles find more problems than one general reviewer, and a single reviewer's judgement varies from run to run, so the extra cost goes where the risk is. The packet's footer says which reviewers ran and why, and their findings (`X1`, `E1`, `W1`) work with `vouch feedback`. The side-effects reviewer's risk call is made by a **council** of independent seats (3 by default, under `verification.council`) that never see each other's answer; the strictest call wins and every vote is shown. One reviewer's risk call can change from run to run on the same diff (Vouch's own PR got medium on one run and high on the next); independent seats make the decision steadier. `council.models` cycles models across seats, for example to mix model families. After fixing a finding, `vouch verify --recheck` (or `recheck` on the MCP `vouch_verify` tool) re-runs the verifier and only the reviewers that found something blocking last time, and carries the clean ones over, marked as reused. A packet with reused reviews can never be *auto*, and the GitHub Action always checks in full.

**Cost budget.** Before any model call, Vouch estimates the run's tokens from the prompt size and the number of calls (the verifier, each specialist, each council seat; reused reviews are free). Over `budget.maxTokens` in `policy.yml` (300k by default), it runs one triage check with `budget.triageModel` (a smaller model) instead of the full checks. The packet says *not fully verified*, and the change needs a person; it can never be *auto*. Every packet records the estimate, and its footer shows the actual tokens used.

**Reading a packet.** The top four lines are the decision, the facts (verdict, risk, criteria proven, files, cost), one line of why, and the verifier's two-sentence summary. Everything else is folded: *What could break*, *Criteria*, *Scope* and *Missing tests*. A section opens by itself when it holds the problem (high risk, a weak or unproven criterion, failing CI tests, a file outside scope). Contract edits and rules a team turned off are never folded away. On a PR the comment is updated in place on every push. See [docs/ROADMAP.md](docs/ROADMAP.md) for what comes next.

### The ledger: does the policy get it right?

The workflow from `vouch init --action` keeps an append-only record on a `vouch-ledger` branch (one JSONL file per month, an orphan branch that shares no history with your code):

- **decision** lines: every PR the Action verifies, with the outcome, verdict, risk, token use, and which agent wrote it (from `Co-Authored-By` trailers, the PR author, or a `claude/`, `codex/`, `cursor/`… branch). The agent is recorded, never trusted: anyone can write a trailer.
- **outcome** lines, from a daily scheduled job: once a PR has been merged for 7 days, whether it was reverted, hot-fixed (a later "fix" commit naming the PR and touching its files), had changes requested on the decided commit, or just stayed merged.

A decision that said a PR could merge (auto or sample) is **right** if the PR merged and nothing went wrong within 7 days. After 20 such decisions with at least 95% right, the daily job opens a PR that switches `mode: shadow` to `mode: live`. A person merges it; Vouch never does.

`vouch ledger` prints the numbers, by agent and by checking setup (verifier only, verifier plus which reviewers, how many council seats), from your clone (no token, no model calls). Each decision line records the checks it rested on, so your own history shows which setups get it right, and whether the extra reviewers earn their cost.

The verify job only has read access and comment rights. Writing the ledger happens in a separate `ledger` job that has `contents: write` but never checks out or runs the PR's code, and Vouch refuses to write to any branch except `vouch-ledger` and `vouch/go-live`. GitHub can't scope a token to one branch, so protect your default branch with a ruleset as well. A settled PR whose merged commit Vouch never decided (a cancelled run, or a push after the last check) is counted as *unscored*, never as right. If the team closes the go-live PR, Vouch doesn't ask again until it's reopened or the `vouch/go-live` branch is deleted. On PRs from forks GitHub hands out a read-only token, so those decisions are skipped with a warning; the ledger never fails a PR.

## Community

- **Questions, ideas, bugs:** open an [issue](https://github.com/manozcodes/vouch/issues/new/choose). The forms ask for what helps, such as `vouch doctor` output.
- **Contributing:** start with [CONTRIBUTING.md](CONTRIBUTING.md). Language packs are a great first contribution. Commits are signed off under the [DCO](https://developercertificate.org).
- **Security:** report privately; see [SECURITY.md](SECURITY.md).
- **Conduct:** everyone follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE). The contract and Proof Packet formats in `packages/spec` are part of that, so any tool can read and write them.
