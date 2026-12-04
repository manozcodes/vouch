# Vouch ledger

Written by the Vouch GitHub Action. One JSONL file per month: a `decision` line for every
merge decision Vouch made on a PR, and an `outcome` line once the PR has settled (merged and
7 days without a revert or hot-fix, reverted, hot-fixed, changes requested, or closed).

Lines are only ever appended. `vouch ledger` summarises it locally.
