---
vouch: "0.1"
id: report-via-github
title: Route security and conduct reports through GitHub
intent: >-
  Nobody's email address is published: security reports go through GitHub's private
  vulnerability reporting, and conduct reports through GitHub's Report content or a no-details
  issue asking for private contact. Also stops npm auto-correcting the CLI's bin entry.
risk: low
scope:
  allow:
    - SECURITY.md
    - CODE_OF_CONDUCT.md
    - docs/GOING-PUBLIC.md
    - packages/cli/package.json
    - .vouch/intents/report-via-github.md
criteria:
  - id: AC1
    text: No placeholder or real email address appears in SECURITY.md or CODE_OF_CONDUCT.md, and no TODO(owner) markers remain outside the checklist.
  - id: AC2
    text: Each file gives a private way to report through GitHub that never asks for details in public.
  - id: AC3
    text: npm pack of packages/cli prints no warnings and still contains three files.
request: >-
  implement next step
---

Step 2 of the going-public checklist, done without an email address.
