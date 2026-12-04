---
vouch: "0.1"
id: vouch-workflow
title: Run Vouch on Vouch's own pull requests
intent: >-
  Every pull request to this repository gets a Proof Packet comment and a merge decision from
  Vouch itself, decisions are recorded on the vouch-ledger branch, and a daily job records how
  merged PRs turned out. The policy stays in shadow mode, so nothing is gated yet.
risk: high
scope:
  allow:
    - .github/workflows/vouch.yml
    - .vouch/.gitignore
    - packages/cli/src/workflow.test.ts
    - packages/cli/package.json
    - pnpm-lock.yaml
request: |-
  Push and try it
criteria:
  - id: AC1
    text: The workflow runs on pull_request and pull_request_review, and the verify job only has contents read and pull-requests write.
  - id: AC2
    text: The ledger job appends the verify job's decision with contents write and never checks out the PR.
  - id: AC3
    text: A daily schedule (and a manual trigger) runs the ledger-update task.
---

The first real run of the v0.3 merge policy and ledger. Expected outcome: needs-you, because the
change touches CI files and this contract is new in the PR.
