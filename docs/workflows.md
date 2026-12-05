# Workflows: Vouch your way

Pick the setup closest to how you work. They all use the same contract, verifier and policy, so you can start with one and add another later without redoing anything. [How Vouch works](how-vouch-works.md) explains the pieces.

| You are… | Start with |
|---|---|
| Vibe coding with an agent, on your own | [Prompt, build, vouch](#prompt-build-vouch) |
| Using Claude Code or Cursor every day | [The agent can't say "done" until Vouch agrees](#the-agent-cant-say-done-until-vouch-agrees) |
| Using any agent that speaks MCP | [Agent works to the contract](#agent-works-to-the-contract) |
| On a team with pull requests | [Every PR gets a Proof Packet](#every-pr-gets-a-proof-packet) |
| Running several agents on one task | [Best of N](#best-of-n) |
| Splitting work across agents | [Lanes](#lanes) |
| Handing a contract to an agent and coming back to a result | [Vouch drives the agent](#vouch-drives-the-agent) |
| Letting agents work overnight | [Unattended runs](#unattended-runs) |

First, once per machine: `pnpm run setup` in the Vouch folder, then `vouch doctor` in your project. It says what's missing and how to fix it.

## Prompt, build, vouch

For one person and one agent, in a terminal or an editor.

```bash
vouch init                                     # once per project: creates .vouch/
vouch new --title "Let support refund single items"
```

Vouch asks a few questions, then writes the contract to `.vouch/intents/`. Read it: the criteria are what "done" means. Then let your agent do the work, and:

```bash
vouch verify
```

The Proof Packet's first lines say whether it's vouched for and why not. Add `--run` to have Vouch run your tests itself and try deliberate bugs on the changed lines, to see whether the tests would notice (set up `checks:` and `mutation:` in `.vouch/policy.yml` once). Hand the open findings back to your agent, then check again cheaply:

```bash
vouch verify --recheck
```

No API key? Run on your Claude plan with `--backend claude-code` (from your own terminal, not inside Claude Code).

## The agent can't say "done" until Vouch agrees

```bash
vouch hook install                     # Claude Code and Cursor; or --agent claude-code|cursor
```

When the agent finishes, the hook checks its change. If it isn't vouched for, the agent gets the findings as its next task and keeps going, up to 3 rounds. It never re-checks a change that hasn't changed, never blocks when there's no contract, and never traps the agent on an error. The installed skill (Claude Code) or rule (Cursor) teaches the agent the same workflow. Inside Claude Code the hook needs `ANTHROPIC_API_KEY`.

## Agent works to the contract

```bash
claude mcp add --scope project vouch -- vouch mcp     # Claude Code; see the README for Cursor and VS Code
```

The agent reads the contract (criteria, scope, the person's own words, its lane), checks its scope as it goes without a model call, and asks Vouch for an independent Proof Packet when it thinks it's done. It never grades itself.

## Every PR gets a Proof Packet

```bash
vouch init --action
```

This adds `.github/workflows/vouch.yml`. Add an `ANTHROPIC_API_KEY` repository secret, or a `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` for a repository you own. Every PR then gets a Proof Packet comment and a merge decision. Put the contract's id or issue number in the branch name so Vouch finds it.

You start in **shadow mode**: the comment says what Vouch would decide, and nothing is blocked. Tune `.vouch/policy.yml` as you learn what you trust:

- `verification:` decides which reviewers run at each risk level
- `needsPerson:` sets paths that always need a person
- `budget:` sets the cost limit per run

The ledger records how each decision turned out. Once Vouch has been right often enough, it opens a PR to switch to **live mode**. You merge it; Vouch never does. Make the Vouch check required, turn on auto-merge, and agents' low-risk, fully proven PRs merge on their own.

## Best of N

Run the same task several times (different agents, models or prompts), each on its own branch, then:

```bash
vouch rank 142-refund-flow try-a try-b try-c
```

Each attempt is checked the same way, against the same contract, and ranked by verdict, merge decision, criteria proven, risk and scope. Verify the winner and open its PR.

## Lanes

Give each agent its own part of the work:

```yaml
lanes:
  - id: frontend
    allow: [web/**]
    criteria: [AC1]
  - id: backend
    allow: [api/**]
    criteria: [AC2]
```

`vouch check` warns when lanes overlap on existing files. Agents see their lanes through MCP, and the packet reports each lane and flags files outside every lane. Keep work in a single lane when its steps depend on each other: parallel agents only pay off when the parts really are separate.

## Vouch drives the agent

For when you've written the contract and want the agent to take it from there:

```bash
vouch new --title "Let support refund single items"   # the contract
vouch run let-support-refund-single-items             # build, verify, fix, stop at the decision
vouch run status latest                               # what happened, step by step
```

Pick the agent once in `.vouch/policy.yml` (`run.agent`: `claude-code`, `codex`, or your own `command`). The agent works in its own worktree; Vouch checks each attempt and sends back only what's still open, up to three times. You get the packet and a worktree to review, commit and push. One agent, one contract, one step at a time: nothing runs in parallel and nothing merges by itself.

## Unattended runs

For agents that work while you sleep:

1. Use `vouch run` (from cron or CI), or install the Stop hook, so every finish is checked.
2. Keep the policy in shadow mode, or require approval for "needs-you", so nothing risky merges unseen.
3. Set a `budget:` so one oversized change can't run up costs.
4. In the morning, read `vouch run status`, the ledger (`vouch ledger`) and the packets, not every diff.

## Make it yours

- **Any language:** ecosystem packs teach Vouch other stacks (see the README).
- **Your conventions:** `vouch feedback` and `vouch learn` turn your corrections into conventions, applied only once you approve them.
- **Your models:** `--model`, `council.models` and `budget.triageModel` pick models per job.
- **Your shell:** `vouch completion bash|zsh|fish`, and `vouch <command> --help`.
