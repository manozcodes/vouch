# Every agent change, vouched for

Coding agents can now write most of a change on their own. The hard part moved: deciding whether what they wrote is actually done, actually what you asked for, and safe to merge. Reading every diff doesn't scale, and an agent saying "all tests pass" is the weakest evidence there is.

Vouch is an independent check for that. You write down what a change should do: an **Intent Contract**, with your request in your own words, the criteria for "done", and the files it may touch. Any agent does the work. Then Vouch checks the result in a separate call that reads the diff and the tests, never the agent's claims, and hands you a **Proof Packet**: which criteria a test actually proves, what else could break, what went out of scope, and a merge decision you can read in thirty seconds.

## What it does

- **Separate builder and checker.** The agent never grades its own work.
- **Proof means a test that would fail.** Implementation code alone proves nothing, and `vouch verify --run` puts small deliberate bugs into the changed lines to see whether your tests notice.
- **Reviewers with one job each** for risky changes (security, side effects, test strength), and a risk call made by independent seats so one unlucky run doesn't decide.
- **Your words, kept.** The contract keeps your request verbatim, and the packet says whether the change matches it.
- **Rules a change can't loosen.** The contract and policy are read from the branch you merge into.
- **Earned trust.** It starts in shadow mode and blocks nothing; a ledger records whether its "may merge" decisions held up, and only then suggests letting low-risk, fully proven changes merge on their own. Vouch itself never merges.

It works wherever you build: the terminal, Claude Code and Cursor (the agent can't say "done" until Vouch agrees), any MCP agent, every pull request through the GitHub Action, or several agents at once (`vouch rank` picks the best attempt).

## What we measured, honestly

We ran Vouch over 48 merged pull requests from 8 large open-source projects, half of them later reverted, all merged after the model's training cutoff.

- **Vouch doesn't predict which pull requests will be reverted.** It flagged nearly all of them, broken or not. We're not going to pretend otherwise.
- **But when a revert gave a concrete reason, the pull request's own packet had usually named that problem before it merged:** fully or partly in 7 of 9 cases (61%), against 0% for a packet from another pull request in the same project.

That second result is the point. The packet doesn't tell you "this will break"; it tells you, before merge, what to look at. Everything built since (the merge policy, the specialist reviewers, `--run`) hasn't been measured that way yet; the ledger measures it on every repository that uses Vouch. Details and how to reproduce: [docs/accuracy.md](accuracy.md).

## Vouch on Vouch

Vouch checks its own pull requests. Running its deliberate-bug check on its own code found two real gaps in its tests, both now covered. Its own reviewers flagged a stale config line and a misleading message in its docs, both fixed. It also had a false positive (calling a dev dependency a runtime one), which led to computing manifest sections as facts instead of leaving them to the model.

## Try it

```bash
npm install -g @vouchdev/cli
vouch doctor
```

Then see [Workflows](workflows.md) for a recipe that fits how you work. Vouch is MIT-licensed; issues and pull requests are welcome.
