# How Vouch works

Vouch exists for one reason: **the agent that writes a change shouldn't be the one that says it's done.** You say what "done" means, any agent (or you) does the work, and Vouch checks the result on its own and shows you the evidence. Everything below follows from that idea.

Vouch doesn't have one right way to be used. A solo builder prompting an agent in the terminal, a team with branch protection and CI, and a fleet of agents working overnight all use the same pieces, combined differently. Each part is a default you can change, not a rule you have to follow. [Workflows](workflows.md) has step-by-step recipes for each kind of setup.

## The building blocks

| Block | What it does | Change it with |
|---|---|---|
| **Intent Contract** | Says what must be true when the work is done: criteria, the files it may touch, the risk, and the person's own words. | `vouch new`, or write `.vouch/intents/<id>.md` by hand |
| **Verifier** | A separate model call that reads the change and its tests, never the agent's claims, and decides which criteria a test actually proves. | `--model`, `--effort`, `--backend` |
| **Specialist reviewers** | Security, side effects and test strength, each read-only with one job, running beside the verifier. | `verification:` in `policy.yml` |
| **Council** | The risk call made by independent seats that never see each other's answer; the strictest wins. | `verification.council` |
| **Fixed rules** | Turn evidence into a verdict and a merge decision: auto, sample or needs-you. No model decides those. | `needsPerson:`, `override:` in `policy.yml`; `review:` in a contract |
| **Proof Packet** | The result: decision first, one line of why, details folded until you need them. | Read it in the terminal, as a PR comment, or as JSON (`--json`) |
| **Run record** | Every run (`vouch verify`, `vouch run`, a Stop hook session) is a folder of plain files: steps, an event log, prompts, agent output and packets. | `vouch run status`; read `.vouch/runs/<id>/` |
| **Pipeline** | `vouch run`: contract → worktree → build with your agent's CLI → verify → fix up to 3 times → stop at the merge decision. Fixed steps, one agent, no model choosing what's next. | `run:` in `policy.yml` |
| **Ledger** | Records every decision and what happened after merging, so you can see whether to trust it more. | `vouch ledger`; the GitHub Action writes it |

## The design choices, and how to bend them

**Separate builder and checker.** However good an agent is, checking its own work is the weakest check there is. Vouch always checks in a fresh call that sees the diff and the tests. *Bend it:* run the check wherever suits you: in your terminal, from the agent through MCP, when the agent stops (the Stop hook), or on every PR.

**Proof means a test that would fail.** Implementation code alone never proves a criterion, and a test that can't fail proves nothing. The test-strength reviewer challenges every "proven" claim, and with `--run` Vouch checks for real: it puts small deliberate bugs into the changed lines and runs your tests against each one. Any bug the tests miss is reported, and the change can't merge on its own. *Bend it:* name your test command and other checks in `policy.yml`, choose how many bugs and how much time, or pass `--test-results` from your own CI run instead.

**Different reviewers for different jobs.** One general reviewer misses things that a reviewer with one job catches. Vouch adds security, side-effects and test-strength reviewers for changes that warrant them. *Bend it:* choose them per risk level in `policy.yml`. A side project can keep the verifier alone; a payments service can run the whole team on everything.

**Check as hard as the change deserves.** A typo fix and a database migration shouldn't get the same scrutiny. The contract's risk and the size of the diff decide, before any model call, how many reviewers run. A cost budget catches runs that would be expensive and drops to a cheap triage check instead. *Bend it:* `verification:` and `budget:` in `policy.yml`.

**Steady judgement for calls no test can settle.** Whether a change is risky is a judgement, and one judgement can change from run to run. Several independent seats make the call, and the strictest wins, so the decision doesn't depend on one lucky or unlucky run. *Bend it:* the number of seats, and which models sit in them (`council.models`), including models from different families.

**Keep the person's words.** Every time a request is summarised, some of it is lost. A contract keeps the request verbatim, the verifier checks the change against it as well as against the criteria, and coding agents get the words through MCP. *Bend it:* edit the request in the contract like any other field; editing it in a PR is flagged like any other contract edit.

**Facts before opinions.** Whatever can be computed is computed, then given to the model as fact: which files reference the changed code, removed exports, changed defaults, which manifest section a new dependency is in, which other open PRs touch the same files. Models are good at judgement and unreliable at bookkeeping, so they get only the judgement.

**Rules come from the branch you merge into.** The contract, policy and conventions that judge a PR are read from the target branch, so a change can't loosen its own rules. This holds however you run Vouch.

**Parallel work in lanes, or not at all.** Agents working side by side do well when each has its own files, and badly when they edit the same files or split work whose steps depend on each other. Contracts can split work into lanes with their own files and criteria, and the Action warns when open PRs overlap. *Bend it:* lanes are optional; leave them out for work one agent does in order.

**More attempts need a judge.** Running several attempts at the same task and keeping the best one only pays off when something reliable picks the winner. `vouch rank` checks each attempt the same way and ranks them.

**Fix loops should be cheap.** When an agent fixes a finding, `--recheck` re-runs the verifier and only the reviewers that found something blocking. The final check always runs in full.

**Trust is earned, then measured.** Vouch starts in shadow mode: it says what it would decide and blocks nothing. The ledger records whether its "may merge" decisions held up, and only after a track record does it suggest going live. Your own history, per agent and per checking setup, is what tells you to trust it more.

## What Vouch doesn't do

Vouch doesn't write code, orchestrate agents or manage a fleet. A manager layer between you and the work adds cost and loses detail. Vouch stays the independent check that any agent, any orchestrator and any person can call, and it never merges anything itself.
