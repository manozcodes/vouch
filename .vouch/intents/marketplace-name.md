---
vouch: "0.1"
id: marketplace-name
title: A unique Action name for the GitHub Marketplace
intent: >-
  The GitHub Action can be listed in the Marketplace, which needs a name no other action, user or
  organisation uses; "Vouch" is taken, so it becomes "Vouch for AI Code". Released as 0.6.2.
risk: low
scope:
  allow:
    - action.yml
    - packages/cli/package.json
    - .vouch/intents/marketplace-name.md
criteria:
  - id: AC1
    text: action.yml's name is "Vouch for AI Code" and nothing else in it changes.
  - id: AC2
    text: The CLI version is 0.6.2 so the release tag matches.
request: >-
  complete remainning step too
---
