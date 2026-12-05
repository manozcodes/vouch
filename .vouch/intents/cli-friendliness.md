---
vouch: "0.1"
id: cli-friendliness
title: Friendlier CLI for developers
intent: >-
  The vouch CLI helps developers when they make mistakes or don't know an option: typos get a
  "Did you mean" suggestion, each command has its own help, options a command doesn't use and
  bad option values are reported before any model call, and the shell completes commands,
  options, values and contract ids.
risk: low
scope:
  allow:
    - packages/cli/src/**
    - README.md
    - .vouch/intents/cli-friendliness.md
criteria:
  - id: AC1
    text: A mistyped command, option or contract id gets an error with the most likely intended one, and exits with code 2 when the command can't run.
  - id: AC2
    text: vouch <command> --help shows only that command's usage entries, all of them, plus the model options for commands that call a model.
  - id: AC3
    text: An option the command doesn't read prints a note naming the command it is for, and the command still runs with the same exit code.
  - id: AC4
    text: A value outside an option's allowed choices, or a KB option that isn't a number, stops the run with code 2 before any model call.
  - id: AC5
    text: vouch completion bash|zsh|fish prints a script that completes commands, each command's options, option values, contract ids and branch names for rank.
  - id: AC6
    text: vouch doctor checks the backend given with --backend, and reports an unknown backend as a failure.
request: >-
  keep improving this product with developer and their friendliness in mind with current
  workflow automation and making 100x better
---

Written by an overnight gnhf run (six iterations), then merged onto main, reviewed, and fitted to the
commands added since (rank, ledger, hook).
