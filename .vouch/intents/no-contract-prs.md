---
vouch: "0.1"
id: no-contract-prs
title: PRs that name no contract follow the merge policy
intent: >-
  A PR that names no contract in a repository with several (a docs or typo fix) isn't blocked
  in shadow mode, and needs a person's approval in live mode, so small changes are easy and
  review still can't be skipped by renaming a branch.
risk: medium
scope:
  allow:
    - packages/cli/src/action.ts
    - packages/cli/src/action.test.ts
    - README.md
    - .vouch/intents/no-contract-prs.md
criteria:
  - id: AC1
    text: In shadow mode, a PR whose branch names none of several contracts passes the check, and the comment lists the contracts and how to name one.
  - id: AC2
    text: In live mode, such a PR fails the check until a member approves its latest commit, and the decision is recorded so an approval clears it on the review event.
  - id: AC3
    text: A contract named in the action's contract input that doesn't exist, or require-contract true with no contract, still fails with code 2.
  - id: AC4
    text: A policy that can't be read is treated as live.
request: >-
  Yes, fix that
---

Follows from the docs PR: Vouch should work for every kind of change, including ones too small for a contract.
