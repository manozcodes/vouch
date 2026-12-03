## What and why

<!-- What does this change, and what problem does it solve? Link the issue: "Fixes #123". -->

## How you checked it

<!-- Tests added or changed, commands you ran, before/after output. If it's meant to make
the verifier better, say how you measured that (a backtest, or real PRs before and after). -->

<!-- Optional: if you used Vouch on this change (`pnpm vouch new` then `pnpm vouch verify`),
paste the Proof Packet or a link to it here. -->

## Checklist

- [ ] `pnpm check` passes (typecheck, tests, build)
- [ ] New behaviour has tests, and the tests make no model calls
- [ ] Docs updated if behaviour or commands changed (README / CONTRIBUTING)
- [ ] Contract and packet formats stay backwards compatible (new fields are optional)
- [ ] Every commit is signed off (`git commit -s`), certifying the [DCO](https://developercertificate.org)
