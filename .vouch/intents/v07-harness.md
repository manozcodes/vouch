---
vouch: "0.1"
id: v07-harness
title: "v0.7: run records and the vouch run pipeline"
intent: >-
  Everything Vouch does is written down as files in .vouch/runs/<id>/, and `vouch run <contract>`
  drives one agent through build, verify and up to three fixes in its own worktree, stopping at the
  merge decision without committing, pushing or merging.
risk: medium
scope:
  allow:
    - packages/cli/src/**
    - packages/spec/src/policy.ts
    - packages/spec/src/policy.test.ts
    - packages/cli/package.json
    - README.md
    - docs/**
    - .vouch/intents/v07-harness.md
criteria:
  - id: AC1
    text: Each vouch verify writes its steps, an event log and its Proof Packet to a run record in .vouch/runs/<id>/, a folder git ignores without any tracked file changing.
  - id: AC2
    text: --recheck and vouch feedback read the last packet from the run records, and still find packets from the old .vouch/.cache/packets.
  - id: AC3
    text: Each Stop hook session is one run record holding its rounds, verify steps and packets.
  - id: AC4
    text: The vouch run status command lists recent runs, and shows one run by id, unique prefix or "latest", as text or JSON.
  - id: AC5
    text: The vouch run command builds in a new git worktree on its own branch, verifies with --run, sends open findings back for up to maxFixRounds fixes, and stops at the merge decision with exit 0 when vouched for and 1 when not.
  - id: AC6
    text: The fix loop stops when the agent changes nothing; a build that changes nothing, a failed agent call or a timeout fails the run with the reason recorded.
  - id: AC7
    text: The agent comes from run in the target branch's policy.yml (claude-code, codex or command), so a branch can't change what runs, and claude-code is refused inside a Claude Code session.
  - id: AC8
    text: Ctrl+C stops the agent's process group and records the run as stopped.
request: >-
  lets go next 0.7
---
