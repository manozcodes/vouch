# .vouch

Intent Contracts for this repository, one per piece of work, in `intents/`.

A contract says what must be true when the work is done: the intent, acceptance
criteria, where the change may land, and how risky it is. Any agent can do the work;
Vouch's independent verifier then checks the change against the contract.

- `vouch new --issue 142` drafts a contract from an issue, asking a few questions first
- `vouch verify` checks your branch against its contract and prints a Proof Packet
- `vouch check` validates every contract file (free, no model calls)
