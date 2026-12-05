---
vouch: "0.1"
id: v06-launch-prep
title: Get Vouch ready to publish and launch
intent: >-
  A new user can install Vouch with one npm command once the owner publishes it: the CLI packs
  into a small, working package, a tagged release publishes it with provenance, CI tests on the
  Node versions that can report failures, and the accuracy doc says honestly what Vouch has and
  hasn't been shown to do.
risk: medium
scope:
  allow:
    - packages/cli/package.json
    - packages/cli/README.md
    - package.json
    - .github/workflows/**
    - README.md
    - CONTRIBUTING.md
    - docs/**
    - .vouch/intents/v06-launch-prep.md
criteria:
  - id: AC1
    text: npm pack of packages/cli contains only the README, package.json and the bundled dist/vouch.mjs, and the installed vouch command runs (--version, init, check, doctor).
  - id: AC2
    text: Pushing a vX.Y.Z tag publishes @vouchdev/cli with provenance only when the tag matches the package version and the full check passes.
  - id: AC3
    text: CI tests on Node 22 and 24, and development requires Node 22+, while the published CLI still declares Node 20+.
  - id: AC4
    text: docs/accuracy.md reports only measured numbers, says Vouch doesn't predict reverts, lists what isn't measured yet, and gives the commands to reproduce it.
request: >-
  Start v0.6
---

The owner's steps (npm organisation and token, contact addresses, history rewrite, going public)
are in docs/GOING-PUBLIC.md.
