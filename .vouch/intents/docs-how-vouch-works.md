---
vouch: "0.1"
id: docs-how-vouch-works
title: Explain Vouch's design in its own voice, with a workflow for every kind of coder
intent: >-
  The docs explain how Vouch works as its own design, without third-party citations or numbers
  it can't back, show that every part can be adapted, and give each kind of coder (solo vibe
  coders, Claude Code and Cursor users, MCP agents, teams on PRs, multi-agent and overnight
  setups) a recipe that works with the commands Vouch has today.
risk: low
scope:
  allow:
    - docs/**
    - README.md
    - .vouch/intents/docs-how-vouch-works.md
criteria:
  - id: AC1
    text: No doc cites the talk, its author or its channel, or quotes study figures Vouch can't back.
  - id: AC2
    text: docs/how-vouch-works.md explains each building block and each design choice, and says how to change it.
  - id: AC3
    text: docs/workflows.md has a recipe for each listed kind of coder, and every command and option it uses exists in the CLI.
  - id: AC4
    text: README and ROADMAP link to the new pages and no longer link to docs/why-it-works.md.
request: >-
  i have why it work section and product is also revolve around. it work does not mean it should
  work same way only, but it should work in all possible way. remove citation/cs dojo etc thing,
  make it/refactor like i build it, modify/modularize/handy and make it work. vouch should work how
  we have been envisioning this platform to be and help all the coders / vibe coders etc.
---

Docs only. The checks are the docs themselves and the commands they name.
