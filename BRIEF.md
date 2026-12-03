# Vouch: product brief

> **Every agent change, vouched for.**
> A human gives the intent. Any agent does the work. Vouch proves the result, so the human can own it.

_Status: design agreed 2026-12-03. Pre-build._

---

## 1. The problem

AI coding agents now write multi-file changes every day. The bottleneck has **shifted from writing code to verifying it**. Teams are drowning in agent PRs they didn't write, can't fully review, and still have to answer for.

Existing tools fall into two groups:
- **Agents** (Claude Code, Codex, Devin…) write the code, and the AI labs will keep making them better for free.
- **Orchestrators** (AppMorphy, Conductor, Orca, Codex app…) run and display agents. None of them prove that a result is correct.

Nobody owns the step where a human **owns a result they didn't write**. Owning it takes proof, not a chat log.

## 2. What Vouch is

An **agent-agnostic ownership and verification plane**. It doesn't write code. Any agent plugs into it.

```
Intent ──► Intent Contract ──► any agent executes ──► Proof Packet ──► human signs off
                                                            │
                         Trust Ledger ◄── outcome (did it hold?) ◄┘
                              │
                              └──► Earned Autonomy (per code zone)
```

1. **Intent Contract.** The human gives intent, context, acceptance criteria, scope (allowed paths), limits and a risk tier. An interviewer generates it from an issue (3 to 5 sharp questions). It's a versioned file in the repo: `.vouch/intents/142-refund-flow.md`.
2. **Any agent executes.** Agents read the contract and report against it through an MCP server.
3. **Proof Packet.** An **independent adversarial verifier** produces the evidence, not the agent that wrote the code. Goal: a human can sign off in 60 seconds.
4. **Outcome tracking.** After merge, Vouch watches whether the change held up.
5. **Earned autonomy.** Each code zone builds a track record, and autonomy grows from it like a driver's license, not an on/off switch.

**Core rule: the agent that wrote the code never grades it.**

## 3. Who it's for

| Segment | Why they pay |
|---|---|
| **Primary: small product teams (5 to 30 engineers)** already running Claude Code or Codex daily | Agent PR overload; they need to know who signs off and on what evidence |
| **Secondary: dev agencies** shipping client work with agents | Liable for results they didn't write; the Proof Packet becomes a **white-label delivery receipt** they show clients |
| Entry: solo builders | Free tier and distribution, not the revenue base |

## 4. Wedge

**Turning intent into a spec, then delivering scoped features with proof.** This is the "2027 to 2029: review gates plus evals in CI" band, the most likely near-term future. Canary and rollback and fault remediation come later, unlocked through earned autonomy.

## 5. The Proof Packet (v0)

Posted as a GitHub PR check plus a comment. Merge is gated on it.

1. **Criteria tracing.** Each acceptance criterion is linked to a test that ran and passed, or flagged **UNPROVEN**. For unproven criteria, the verifier writes the missing test. *This is the magic moment.*
2. **Scope check.** Files touched are compared with the paths the contract allowed; out-of-scope edits are flagged.
3. **CI and regression summary** on one screen.
4. **Risk tier and blast radius**: what depends on the touched code.

v1 adds screenshots or a preview link for UI changes, and LLM evals for AI features.

**Verification runs in the customer's own GitHub Actions, using their own LLM key.** Vouch runs no infrastructure for it, keeps high margins, and the verifier is independent by design.

## 6. Earned autonomy

**What trust attaches to:** a code zone (a path glob) crossed with the risk tier. The agent and contract type are recorded as attributes only, because models change every month and code zones don't.

| Level | Meaning |
|---|---|
| L0 | A human reviews everything |
| L1 | A human signs off on the Proof Packet only (60 seconds) |
| L2 | Auto-merge when the packet is green and risk is low |
| L3 | Auto-merge plus canary and auto-rollback |
| L4 | Self-remediation of known faults |

- **Promotion:** N consecutive contracts held, with zero reverts for 14 days.
- **Demotion:** any revert or incident drops the zone one level immediately. Trust is slow to earn and quick to lose.
- **v0 outcome signal:** git only. Reverts and follow-up fix commits touching the same lines within 14 days, with no integrations. v2 adds Sentry and incident tools.

This trust history is the **moat**: a data asset that builds up per repo and that neither the AI labs nor a fork can copy.

## 7. Open vs paid

| Open source (in the repo) | Hosted and paid |
|---|---|
| Intent Contract format (aims to become the standard) | Trust Ledger and history across PRs |
| `vouch` CLI and interviewer | Autonomy levels and promotion/demotion |
| GitHub Action plus verifier | Org dashboard (read-only trust page first) |
| MCP server | Agency white-label receipts |
| Proof Packets | |

## 8. Pricing (draft)

- **Free:** 1 private repo, unlimited public repos
- **Team:** about $29 per active repo per month, or about $49 per team, bring your own LLM key
- **Agency:** priced per client repo, includes white-label receipts

## 9. Distribution

- **Open standard:** the contract format, CLI and Action are free and spread through repos.
- **Build in public:** short videos and threads, starting with the backtest results.
- **Direct outreach** to agencies and to teams posting about agent PR overload.

## 10. Riskiest assumption, and how to test it first

> **Is criteria tracing accurate enough to trust?**

**Week 1 backtest, no customer needed:** take about 30 merged PRs from active open-source repos that have linked issues. Turn each issue into a contract, run the verifier, and score it. Did the packet match reality? Did it flag PRs that were later reverted? The results are also the first build-in-public post.

Next assumptions to test, in order: reviewers really do sign off faster with a packet → humans will write contracts (interviewer friction) → people will pay.

## 11. Build plan (solo, Claude-assisted)

**Stack:** TypeScript end to end in a pnpm monorepo, the Claude Agent SDK for the verifier, BYO API key.

```
vouch/
  spec/     # Intent Contract + Proof Packet schemas (open standard)
  cli/      # `vouch new` interviewer, `vouch verify` local run
  action/   # GitHub Action: verifier → Proof Packet PR comment + check
  mcp/      # MCP server: agents read contract, report progress
  backtest/ # OSS PR backtest harness
```

**Week 1**
- [ ] Contract and packet schemas (`spec/`)
- [ ] `vouch new`: issue → interviewer → contract file
- [ ] Verifier Action: criteria tracing plus CI summary → PR comment
- [ ] Backtest harness run on about 30 open-source PRs; publish results

**Week 2**
- [ ] Scope check, risk tier and blast radius
- [ ] MCP server
- [ ] Local trust ledger file (`.vouch/ledger.json`)
- [ ] Dogfood on own repos (design partner #1 is me)

**Weeks 3 to 4:** hosted ledger, autonomy levels, billing, agency receipts. Starts only once the backtest shows tracing works.

## 12. Long-term roadmap

| Horizon | Vouch unlocks |
|---|---|
| 2027 to 2029 (more likely) | Review gates plus proof in CI → **L1 to L2** |
| 2030 to 2032 (plausible) | Multi-agent teams, self-healing for known faults → **L3 to L4** |
| 2033 to 2035 (speculative) | Outcome-driven development: contracts express outcomes and Vouch governs autonomous product ops |

## 13. Name notes

"Vouch" is a working name with crowded namespaces:
- npm `vouch` and `vouch-cli` are taken. The `@vouchdev/cli` scope and `vouchci` are free.
- vouch.dev is parked for sale (Afternic). vouch.ai, vouch.sh, vouch.run and vouch.tools are registered.
- No nameservers found (likely unregistered): `vouchci.dev`, `tryvouch.dev`, `vouchhq.dev`, `vouchit.dev`.
- Existing brands to keep in mind: Vouch (startup insurance) and vouch-proxy (a popular open-source SSO proxy).
