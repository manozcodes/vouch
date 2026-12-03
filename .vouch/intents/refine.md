---
vouch: "0.1"
id: refine
title: Add `vouch refine` command to improve an existing intent contract in place
intent: Add a `vouch refine <intent-file>` CLI command that proposes improvements to an existing
  intent contract and shows them as a diff. By default it asks before changing anything. Once
  confirmed, it overwrites the file in place. It also supports `--yes` for non-interactive runs and
  `--check` for CI. The refinement logic lives in packages/core, and the CLI is a thin wrapper
  around it.
risk: medium
scope:
  allow:
    - packages/core/src/**
    - packages/cli/src/**
  deny: []
limits: {}
criteria:
  - id: AC1
    text: Running `vouch refine <file>` interactively on an intent that has refinements prints a diff
      between the current and proposed contents and asks for confirmation. If the user confirms, the
      file is overwritten in place. If the user declines, the file is left byte-for-byte unchanged.
  - id: AC2
    text: Running `vouch refine <file> --yes` applies the proposed refinements without prompting and
      overwrites the original file. No new or revision files are created in the intents directory.
  - id: AC3
    text: Running `vouch refine <file> --check` never modifies the file. It exits non-zero when
      refinements would be made and exits zero when none would be made.
  - id: AC4
    text: After `vouch refine <file> --yes` has been applied, running `vouch refine <file> --check` on
      the same file exits zero.
  - id: AC5
    text: A refined intent file passes validation against the intent schema in packages/spec. Every
      existing file in .vouch/intents/ and examples/intents/ still passes validation without being
      edited.
---

**Background**
- The original request was just the word "refine". The requester's clarifications define it as a new `vouch refine` subcommand that improves an existing intent contract under `.vouch/intents/`.
- The requester wants the product to be marketable later. That means a clean core/CLI split, and it is not a feature requirement.

**Constraints from the requester**
- Put the refinement logic in `packages/core`, with unit tests there. `packages/cli` only wires up the `refine` subcommand and its flags (`--yes`, `--check`).
- Do not change `packages/spec` or `packages/backtest`. Any new intent fields must be optional, and the schema must not change in a breaking way.
- Git history is the version record, so there are no backup or revision files.

**Open question for the reviewer**
- The request doesn't say *which* improvements refine should make, for example tightening vague criteria, adding missing fields or normalising formatting. Check that the chosen heuristics are reasonable and deterministic. The `--check` and idempotency behaviour depends on refine giving the same result every time it runs on the same input.
