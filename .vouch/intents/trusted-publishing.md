---
vouch: "0.1"
id: trusted-publishing
title: Publish to npm with trusted publishing, no token
intent: >-
  Releases of @vouchdev/cli publish through npm trusted publishing: npm verifies the release
  workflow's GitHub identity, so no npm token is stored in the repository.
risk: medium
scope:
  allow:
    - .github/workflows/release.yml
    - .vouch/intents/trusted-publishing.md
criteria:
  - id: AC1
    text: The release workflow publishes without NPM_TOKEN or NODE_AUTH_TOKEN, using id-token write permission.
  - id: AC2
    text: The workflow installs npm 11.5.1 or newer before publishing, and still checks the tag against the version and runs the full check first.
request: >-
  Trusted publishing
---
