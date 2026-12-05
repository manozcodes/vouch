---
vouch: "0.1"
id: now-public
title: Update the docs now that Vouch is public
intent: >-
  The README and checklist reflect that the repository is public and the CLI is on npm: no
  "private repository" or "ask to be a collaborator" notes, the Action works anywhere, and the
  going-public checklist records what's done and what's open.
risk: low
scope:
  allow:
    - README.md
    - docs/GOING-PUBLIC.md
    - .vouch/intents/now-public.md
criteria:
  - id: AC1
    text: README no longer says the repository is private or asks readers to become collaborators, and says the Action works in any repository with a way to pin a release tag.
  - id: AC2
    text: docs/GOING-PUBLIC.md records the status, including that old commits remain fetchable through pull-request refs.
request: >-
  go next
---
