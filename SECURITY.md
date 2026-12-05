# Security

Vouch reads code changes, runs in CI with access to an API key, and its verdicts can gate merges, so we take security reports seriously.

## Reporting a vulnerability

Please **don't open a public issue about the vulnerability.** Report it privately through GitHub: **Security → Report a vulnerability** on this repository. Only the maintainers can see it. If that button isn't available to you, open an issue titled "Security contact request" with **no details**, and a maintainer will set up a private report with you. Include what you found, how to reproduce it, and what it could let an attacker do. You'll get an acknowledgement within a few days. We'll agree a fix and disclosure date with you, and credit you unless you'd rather not be.

Supported: the latest release and `main`.

## What Vouch does with secrets

- **API keys** come from the environment, a `.env` file in the folder you run it from, or an `ant` login profile. Vouch never writes them to disk, logs or packets. A `.env` can only set `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `VOUCH_MODEL` and `VOUCH_BACKEND`. Settings that change where data goes or what runs (`ANTHROPIC_BASE_URL`, `VOUCH_CLAUDE_BIN`, proxies, `NODE_OPTIONS`) are ignored there with a warning, so a repository you clone can't redirect your key or swap the program Vouch runs.
- **The `claude-code` backend** runs your local `claude` CLI and removes `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` from that child process, so it can't silently bill API credits. It refuses to run inside a Claude Code session.
- **The GitHub Action** only updates a Proof Packet comment written by its own account (`comment-author`), so a look-alike comment can't hide the real packet. It fails, rather than passing quietly, when the contract is ambiguous or a named contract is missing. It receives the key as an input from a repository secret. Pull requests from forks don't get secrets on `pull_request` events, which is the safe default. Don't switch it to `pull_request_target` with a checkout of the fork's code: that hands your secrets to untrusted code.
- **`.vouch/`** holds contracts, the repo profile, approved conventions and feedback signals. It's meant to be committed. Don't put secrets or personal data in contracts or feedback reasons.

## Threat model: the verifier reads untrusted input

A pull request's diff, its tests and its linked issue are written by whoever opened it, and the verifier is a language model that reads all of them. Text in a diff can try to persuade the verifier that criteria are proven ("prompt injection"). So:

- **A Proof Packet is evidence for a human reviewer, not an approval.** Don't auto-merge on a ✅ verdict alone, especially for outside contributions.
- **A change can't rewrite its own rules.** The contract, approved conventions, repo profile and ecosystem packs are read from the target branch, not from the change. If a change edits its contract, it's judged against the target branch's version and the edit is flagged for review. A contract that only exists in the change counts as unreviewed: the Action raises the verdict to at least *attention* (`new-contract: review`).
- **Untrusted text is fenced.** The diff, the tests and issue text are wrapped in a block marked with a random per-run id, which the author can't close early. Added text that addresses an AI reviewer is flagged by rule, without asking the model, and needs a person.
- **Skipped and failing tests don't count.** Added skip or focus markers are flagged. With CI results (`--test-results`), failures raise the verdict, and evidence that points at a failed or skipped test is downgraded from *proven*.
- The parts Vouch decides by rule, not by model, can't be argued with: the verdict policy, the scope check, denied paths, contract-edit detection, merge-duplicate detection, skipped tests, injection tripwires and impact signals.
- Reports of injection that flips a verdict, or that gets the Action or CLI to run commands, write files outside the repository, or leak secrets, are in scope and very welcome.

Out of scope: a verifier judgement you disagree with on an honest change (please open a normal issue), and model cost from very large diffs (each run prints its token use; review big PRs by hand).
