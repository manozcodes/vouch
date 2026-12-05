---
vouch: "0.1"
id: v05-test-strength
title: Run checks and test the tests with deliberate bugs
intent: >-
  vouch verify --run runs the contract's named checks from policy.yml and tries deliberate bugs on
  the changed lines against the tests, then reports the results as facts, so a change is judged by
  what actually ran, not only by what a model read.
risk: medium
scope:
  allow:
    - packages/spec/src/**
    - packages/core/src/**
    - packages/cli/src/**
    - action.yml
    - README.md
    - docs/**
    - .vouch/policy.yml
    - .vouch/intents/v05-test-strength.md
criteria:
  - id: AC1
    text: Named checks from the target branch's policy run with a timeout that stops the whole command, and their result and output tail appear in the packet; a failed, timed-out or undefined check needs a person.
  - id: AC2
    text: Deliberate bugs are made only on changed lines of shipped code, one at a time, skipping comments, imports, strings and prose, spread across lines, capped by maxMutants and timeBudgetSec.
  - id: AC3
    text: Every file changed for a deliberate bug is restored byte for byte, including after an interrupted run.
  - id: AC4
    text: A bug the tests don't catch is reported to the verifier and keeps the change from auto; tests that pass with every bug caught count as the tests having run.
  - id: AC5
    text: Nothing runs without --run (or run-checks in the Action, or run on the MCP tool).
checks: [test]
request: >-
  start v0.5 and finish it
---

Roadmap v0.5. Run against Vouch's own suite, the deliberate bugs found two real gaps in its tests;
both are covered now.
