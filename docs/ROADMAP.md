# Vouch roadmap

**Positioning:** let your agents merge their own code safely. Vouch is the neutral trust layer that works with any coding agent. It does not orchestrate agents or write code.

**First users:** small teams (2–20 engineers) whose agents open PRs. **Goal:** adoption through a public launch.

Decided December 2026. Items 8–17 are planned in detail after launch, once the ledger has a few weeks of real data.

## Principles

- **Vouch never merges.** It publishes a `Vouch policy` check. A team makes that check required instead of required approvals and turns on GitHub auto-merge. When an outcome is "Needs you", the check turns green once a person approves the PR.
- **What judges a PR comes from the target branch:** the contract, `.vouch/policy.yml` and `verify:` commands. A PR can't loosen its own rules.
- **Contracts can only make the policy stricter.** Removing one of the "always needs a person" defaults needs an `override:` entry with a reason, and every packet shows it.
- **Decisions are deterministic code, never the model.**

## The three outcomes

| Outcome | When |
|---|---|
| **Auto** | Verdict `pass`, risk `low`, no trigger from the "always needs a person" list, fully verified (within budget, tests proved able to fail) |
| **Sample** | `pass` with risk `medium`, or `low` with weak proof. Merges and appears in the digest for checking after merge. |
| **Needs you** | `attention` or `fail`, risk `high`, any trigger, over budget, or a contract that is new in this PR |

**Always needs a person (defaults):** database migrations, auth, payments and secrets paths, CI and workflow files, dependency changes, `.vouch/`, removed public exports, and a blast radius over the threshold. Teams can add to this list freely.

**Shadow mode** is the default. The check is neutral and only reports what it would have decided. After 20 shadow decisions with at least 95% agreement, Vouch suggests going live through a one-line config PR that a person merges. Only the decision about the commit that actually merged is judged. It counts as right when the PR wasn't reverted or hot-fixed within 7 days, and wrong when it was, or when a reviewer asked for changes on that commit.

## Releases to launch

| Release | Items |
|---|---|
| **v0.3** (done) | `.vouch/policy.yml`, the three outcomes, shadow mode, the `vouch-ledger` branch (monthly JSONL, `ledger: 1`, records which agent and model wrote the PR), a 30-second packet that updates in place. Vouch starts checking its own PRs. |
| **v0.4** (done) | Cost budgets: over budget means a cheap triage pass, "not fully verified", and never Auto. Stop hook and Agent Skill for Claude Code and Cursor: blocks with findings for at most 3 rounds, runs only when the diff changed, and nudges once without blocking when there's no contract. |
| **v0.5** (done) | Test-strength check: changed lines only, at most 20 broken versions, 5 minutes; a test that still passes against broken code proves nothing. Named `verify:` checks in `policy.yml`, run in CI or locally with `--run`. |
| **v0.6** (built; publishing and going public are the owner's steps in [GOING-PUBLIC.md](GOING-PUBLIC.md)) | `docs/accuracy.md` with a reproducible backtest, `@vouchdev/*` published on npm, the [going-public checklist](GOING-PUBLIC.md). **Launch.** |

## Checking design (December 2026)

Described in [how-vouch-works.md](how-vouch-works.md), built ahead of v0.4: the person's request kept verbatim and checked against; specialist reviewers (security, side-effects, test-strength); checking depth set by risk in `policy.yml`; a council of independent risk calls; `vouch verify --recheck`; `vouch rank` for best of N; lane checks across open PRs; lanes in contracts; and the ledger recording which checks each decision rested on. The test-strength reviewer covers part of v0.5's test-strength check with a model; v0.5 still adds the mutation-based check that runs the tests.

## After launch: a sequential harness (decided December 2026)

Vouch grows from a check into a **harness**: it runs a fixed series of steps around one agent at a time, and every step after the first is gated by Vouch's own checks. It is **not an orchestrator**: no model decides what to work on, there's no fleet, and nothing runs in parallel by default. Every phase ships on its own and is measured in the ledger before the next one starts.

| Release | Phase | Scope | Out of scope |
|---|---|---|---|
| **v0.7** (built) | **H1: Everything is a file** | `.vouch/runs/<id>/` holds one record per run (steps, status, an event log); `vouch run status` reads it. Packets, recheck state and hook state move into it. | New model calls or agents |
| **v0.7** (built) | **H2: A sequential pipeline** | `vouch run <contract>`: check the contract → build (hand off to the agent's own CLI, chosen in `policy.yml`) → `verify --run` → fix loop (up to 3 rechecks) → stop at the merge decision. Each run gets its own git worktree; steps advance mechanically. | Parallel runs, a scheduler, merging by itself |
| **v0.8** | **H3: Skills as steps** | Each step is a skill (`SKILL.md`); `policy.yml` lists the pipeline (`pipeline: [plan, build, verify, review, reflect]`). Default skills ship with Vouch; teams swap or add their own. | A plugin API or new code paths |
| **v0.8** | **H4: Brain and reflection** | A `reflect` step turns repeated findings into notes, conventions or lint rules (item 11 below), building on `learn`, feedback and the ledger. Relevant notes go to the build step. | Notes applied without a person's approval |
| later | **H5: Earned parallelism** | Lanes and best of N (`vouch rank`) as pipeline options, only once the ledger shows the single-agent pipeline is reliable. | Parallel by default |

Risks to plan for: agent CLIs change often (small, tested adapters); Claude Code won't start a nested session (run the pipeline from your own terminal or CI); unattended runs need the budget and shadow mode on; every step costs tokens, so each is measured.

## After launch (to be planned with real data)

8. Ask fewer interview questions
9. Draft contracts from issues and alerts
10. Interop with spec tools (Spec Kit, Kiro, `AGENTS.md`)
11. Turn repeated findings into lint rules, denied paths or conventions
12. Weekly report of findings grouped by root cause
13. Morning digest of what merged automatically
14. Track record for each agent and model
15. Production feedback (Sentry errors, reverts)
16. Stale-contract detection
17. Signed Proof Packets (in-toto/Sigstore) for audit and compliance

## Not building

- An agent orchestrator: a scheduler model choosing work, a fleet, or parallel runs by default. The harness above runs steps in order around one agent at a time.
- A coding agent of our own
- A separate web dashboard before the GitHub and Slack experience is excellent
- A hosted tier: teams bring their own API key in CI, or use their Claude plan locally
