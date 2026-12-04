---
vouch: "0.1"
id: merge-policy
title: Merge policy with auto, sample and needs-you outcomes
intent: >-
  Every verified change gets a deterministic merge outcome (auto, sample or needs-you) from a
  repo-wide policy read from the target branch, so teams can let agents' PRs merge on their own
  while risky changes still wait for a person. Vouch never merges; it reports, and in live mode
  gates its check.
risk: high
scope:
  allow:
    - packages/spec/src/**
    - packages/core/src/**
    - packages/cli/src/**
    - examples/workflows/**
    - README.md
    - docs/**
criteria:
  - id: AC1
    text: Auto is only possible for a pass verdict, low risk, CI test results present, and no built-in or team rule firing.
  - id: AC2
    text: Migrations, auth, payments, secrets, CI files, dependency changes, .vouch config, removed exports and a wide blast radius each make the outcome needs-you unless the policy overrides that rule with a reason.
  - id: AC3
    text: The policy is read from the target branch; a change that edits .vouch/policy.yml is judged by the target branch's version and needs a person.
  - id: AC4
    text: In shadow mode the Action's exit code is unchanged from fail-on; in live mode needs-you fails the check unless a member (not a bot) approved the PR's current head commit.
  - id: AC5
    text: A pull_request_review run re-checks approval from the decision recorded in Vouch's own comment, without a model call, and text in the packet can't forge that record.
  - id: AC6
    text: Existing contracts and packets without the new fields still parse.
review: always
---

Decided in docs/ROADMAP.md (v0.3). The ledger and agent detection are the next part of v0.3.
