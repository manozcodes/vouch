# Security

Vouch reads code changes, runs in CI with access to an API key, and its verdicts can gate merges, so we take security reports seriously.

## Reporting a vulnerability

<!-- TODO(owner): replace security@vouch.invalid with the real address before going public. -->
Please **don't open a public issue.** Report it privately through GitHub: **Security → Report a vulnerability** on this repository. If that isn't available to you, email **security@vouch.invalid**. Include what you found, how to reproduce it, and what it could let an attacker do. You'll get an acknowledgement within a few days. We'll agree a fix and disclosure date with you, and credit you unless you'd rather not be.

Supported: the latest release and `main`.

## What Vouch does with secrets

- **API keys** come from the environment, a `.env` file in the folder you run it from, or an `ant` login profile. Vouch never writes them to disk, logs or packets.
- **The `claude-code` backend** runs your local `claude` CLI and removes `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` from that child process, so it can't silently bill API credits. It refuses to run inside a Claude Code session.
- **The GitHub Action** receives the key as an input from a repository secret. Pull requests from forks don't get secrets on `pull_request` events, which is the safe default. Don't switch it to `pull_request_target` with a checkout of the fork's code: that hands your secrets to untrusted code.
- **`.vouch/`** holds contracts, the repo profile, approved conventions and feedback signals. It's meant to be committed. Don't put secrets or personal data in contracts or feedback reasons.

## Threat model: the verifier reads untrusted input

A pull request's diff, its tests and its linked issue are written by whoever opened it, and the verifier is a language model that reads all of them. Text in a diff can try to persuade the verifier that criteria are proven ("prompt injection"). So:

- **A Proof Packet is evidence for a human reviewer, not an approval.** Don't auto-merge on a ✅ verdict alone, especially for outside contributions.
- The parts Vouch decides by rule, not by model, can't be argued with: the verdict policy, the scope check, denied paths, merge-duplicate detection and impact signals.
- Reports of injection that flips a verdict, or that gets the Action or CLI to run commands, write files outside the repository, or leak secrets, are in scope and very welcome.

Out of scope: a verifier judgement you disagree with on an honest change (please open a normal issue), and model cost from very large diffs (each run prints its token use; review big PRs by hand).
