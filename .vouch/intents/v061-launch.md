---
vouch: "0.1"
id: v061-launch
title: Launch docs and the first tokenless release (0.6.1)
intent: >-
  New visitors see what Vouch does at the top of the README with a real Proof Packet, can read an
  honest launch write-up, and 0.6.1 ships the bin fix through trusted publishing.
risk: low
scope:
  allow:
    - README.md
    - docs/**
    - packages/cli/package.json
    - .vouch/intents/v061-launch.md
criteria:
  - id: AC1
    text: The README shows install and usage commands and a real packet's first lines, linking the full packet on PR #3.
  - id: AC2
    text: docs/launch-post.md states only measured results, including that Vouch doesn't predict reverts, and links docs/accuracy.md.
  - id: AC3
    text: The CLI version is 0.6.1.
request: >-
  whats open and pending thing, please complete
---
