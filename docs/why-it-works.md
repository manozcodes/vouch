# Why Vouch works the way it does

Vouch is built from a handful of agent orchestration patterns that research and practice support. This page says which pattern each part of Vouch uses and why, so you can judge the design rather than take it on faith.

The patterns come from YK Sugi's talk [*7 agent orchestration patterns backed by research*](https://www.youtube.com/watch?v=IA6tr2Vq-3s) (CS Dojo, November 2026; citations at [g.dev/ai/patterns](https://g.dev/ai/patterns)). The numbers below are as the talk reports them. Check the cited studies before relying on a specific figure.

## The starting point: more agents isn't automatically better

Adding agents to a problem has a coordination cost. The talk reports three effects:

- Edits to the same files from parallel agents fail about 30% more often.
- When each step depends on the one before, adding agents lowered accuracy by 39% to 70% compared with one agent.
- Every manager agent between the person and the worker drops details.

Split into truly independent parts, the same work went up to 89.8% better than with one agent. So the question is never "how many agents" but "which pattern fits this task". Vouch's job is to be the checking layer that every pattern needs.

## Pattern by pattern

| Pattern | What the research says | Where it is in Vouch |
|---|---|---|
| **Separate builder and verifier** | A separate verifier with fresh context checks work better than the builder checking itself. Use it for changes that matter. | The core of Vouch. The agent never grades its own work: the verifier is a separate call that sees the diff and the tests, not the agent's claims. |
| **Team of specialist reviewers** | Reviewers given distinct roles find more problems than everyone using the same general checklist. This held for people in a 1995 study and for AI judges more recently. | `security`, `side-effects` and `test-strength` reviewers run alongside the verifier, read-only, each with one job. Fixed rules turn their findings into verdict inputs. |
| **Choose the pattern by task** | Simple tasks: one agent. Medium: builder and verifier. Large changes: add a team of reviewers. | `verification:` in `policy.yml` picks the reviewers by the contract's risk and the size of the diff, before any model call. |
| **Council of models** | Independent proposals, judged without knowing which model made which, cover each other's blind spots. This is strongest where no automatic test exists. | The risk call (a judgement with no test) is made by independent seats that never see each other's answer, and the strictest call wins. `council.models` can mix model families. A single risk call varied between medium and high on the same diff of Vouch's own first PR. |
| **Best of N with automatic checks** | Retrying in parallel and keeping the best works far better when an automatic check picks the winner. The talk reports 15.9% at one try rising to 56% at 250 with automatic checks, levelling off without them. | `vouch rank` verifies N attempts at one contract the same way and ranks them. Vouch is the automatic check. |
| **Split work into lanes** | Parallel work pays off when the parts are cleanly separable, with each lane editing only its own files. | `lanes:` in a contract gives each part its own files and criteria. The packet reports per lane and flags files outside every lane or shared between lanes. The Action warns when open PRs overlap. |
| **Pass instructions verbatim** | Paraphrasing a person's request at each handoff loses context. Pass the original words. | `request:` keeps the person's words. The verifier checks the change against them, not only against the criteria (a paraphrase), and agents get them through MCP. |
| **The full loop** | Design, then build and check, then specialist review, then re-run only the reviewers that found blocking problems. | `vouch verify --recheck` re-runs the verifier and only the reviewers that blocked, for an agent's fix loop. The final check (CI) always runs in full. |

## What Vouch adds on top

The patterns say how to organise agents. Three of Vouch's own rules make that safe to automate:

- **Deterministic decisions.** Models gather evidence; fixed rules in `packages/spec` decide the verdict and the merge outcome. The gate is auditable and stable.
- **Rules from the target branch.** The contract, policy and conventions that judge a PR are read from the branch it merges into, so a change can't loosen its own rules.
- **Measured, not assumed.** The ledger records every decision, the checks it rested on and what happened after merging. `vouch ledger` shows, from your own history, which checking setups and which agents earn trust. The research is a starting point; your data decides.

## What isn't here

Vouch doesn't orchestrate agents or run a "chief of staff" agent. The talk itself shows that a manager layer adds coordination cost and loses detail. Vouch stays the checking step that any orchestrator, or any person, can call.
