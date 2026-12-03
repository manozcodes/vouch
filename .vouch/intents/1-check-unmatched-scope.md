---
vouch: "0.1"
id: 1-check-unmatched-scope
title: vouch check warns about contract scope globs that match no tracked files
intent: "Have `vouch check` report, for each contract, any `scope.allow` or `scope.deny` glob that
  matches no file currently tracked in the repo. These are warnings, not errors: the exit code and
  the no-model-call guarantee stay unchanged."
risk: medium
scope:
  allow:
    - packages/cli/src/**
    - packages/core/src/**
    - packages/spec/src/**
  deny: []
limits: {}
criteria:
  - id: AC1
    text: For a valid contract whose scope.allow includes a glob matching no tracked file (e.g.
      `test/e2e/**`), `vouch check` prints a warning naming the contract and that glob.
  - id: AC2
    text: For a valid contract whose scope.deny includes a glob matching no tracked file, `vouch check`
      prints a warning naming the contract and that glob.
  - id: AC3
    text: Globs that match at least one tracked file produce no warning.
  - id: AC4
    text: When every contract is valid, `vouch check` exits 0 even if scope-glob warnings were printed.
  - id: AC5
    text: When a contract is invalid, `vouch check` still exits 1.
  - id: AC6
    text: "`vouch check` makes no model/LLM calls while computing these warnings."
---

- **Motivation:** contracts are often drafted before any code exists, so the drafter guesses paths.
  - In the backtest it guessed globs like `test/e2e/**` and `examples/mocks/**` that didn't exist.
  - As a result, changes were flagged out of scope for no reason.
- **Why a warning, not an error:** a glob can legitimately point at a folder the work will create.
- **"Tracked" files:** this means files tracked in the repo, e.g. as reported by `git ls-files`, not every file present on disk.
- **Constraint:** `vouch check` must remain free, with no model calls.
