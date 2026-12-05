# Going public: owner checklist

**Status (December 2026):** public, with `@vouchdev/cli` 0.6.0 on npm. `BRIEF.md` was removed from every branch and tag; the old commits can still be fetched through GitHub's pull-request refs, which only GitHub Support can purge (not requested). Still open: the steps under "Invite people in", and switching the release workflow to npm trusted publishing.

Everything left to do before this repository is made public, in order. Placeholders in the
content are marked `TODO(owner)`; find them all with:

```bash
grep -rn "TODO(owner)" --exclude-dir=node_modules --exclude-dir=.git .
```

Delete this file once you're done (or keep it as a record).

## 1. Fill in the placeholders

- [x] Reports go through GitHub, so no email address is published: security through private vulnerability reporting (switched on in step 5), conduct through GitHub's Report content or a no-details issue asking for private contact.
- [ ] Optional: add a project email (an alias, not a personal address) to `SECURITY.md` and `CODE_OF_CONDUCT.md` if you want a channel outside GitHub.

## 2. Settle the name

"Vouch" is also the name of a startup insurer and of a popular open-source SSO proxy (vouch-proxy). The npm names `@vouchdev/cli` and `@vouchdev/spec` were free as of December 2026; the `vouchdev` npm organisation still has to be created. Renaming later means changing the package names, the Action's `uses:` line and every link, so decide before launch.

- [x] Keep "Vouch", or pick a new name.
- [x] Create the npm organisation (npmjs.com → Add organization) if you'll publish packages.

## 3. Take the business plan out of the history

`BRIEF.md` (pricing, segments, go-to-market, riskiest assumption) is in the git history. Deleting the file isn't enough: anyone could read it from an old commit once the repository is public. Nothing else in the repository references it.

- [x] Save `BRIEF.md` somewhere private (a private repo, notes app or doc).
- [x] Rewrite the history without it. This needs a force push, and everyone with a clone must re-clone afterwards:

```bash
# Back up the full repository first
git clone --mirror https://github.com/manozcodes/vouch.git vouch-backup.git

# Rewrite in a fresh clone (install the tool: brew install git-filter-repo, or pip install git-filter-repo)
git clone https://github.com/manozcodes/vouch.git vouch-clean
cd vouch-clean
git filter-repo --invert-paths --path BRIEF.md
git log --all --oneline -- BRIEF.md          # must print nothing

# Replace GitHub's history (filter-repo removes the remote on purpose)
git remote add origin https://github.com/manozcodes/vouch.git
git push --force --all
git push --force --tags
```

- [ ] Tell collaborators to delete their clone and clone again. Pulling into an old clone brings the old history back.
- [x] Check the files that are about to become public:
  - `README.md` publishes the backtest findings. That's intended, and they're honest, including the failed replication.
  - `backtest-data/` is gitignored and was never committed.
  - `.vouch/` holds Vouch's own contracts and profile, which are fine to publish.

## 4. Make it public

- [x] `gh repo edit manozcodes/vouch --visibility public --accept-visibility-change-consequences`
- [x] Add a description, website and topics, e.g.:

```bash
gh repo edit manozcodes/vouch \
  --description "Intent contracts and independent Proof Packets for AI-written code" \
  --add-topic ai-agents --add-topic code-review --add-topic developer-tools --add-topic github-actions --add-topic llm
```

## 5. Settings that only work once it's public

- [x] **Private vulnerability reporting** (SECURITY.md points to it). GitHub returns 404 for this on private repositories:

```bash
gh api -X PUT repos/manozcodes/vouch/private-vulnerability-reporting
```

- [x] **Protect `main`.** Changes then go through pull requests with passing CI, the DCO check and a review; nobody can force-push. Branch protection on private repositories needs a paid plan, which is why it isn't on yet. `enforce_admins: false` lets you, the admin, merge your own PRs while you're the only maintainer.

```bash
gh api -X PUT repos/manozcodes/vouch/branches/main/protection --input - <<'EOF'
{
  "required_status_checks": { "strict": true, "contexts": ["check (22)", "check (24)", "DCO sign-off"] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 1, "require_code_owner_reviews": true },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

- [x] **Discussions** for questions and ideas: `gh repo edit manozcodes/vouch --enable-discussions`, then add a link in `.github/ISSUE_TEMPLATE/config.yml`.
- [x] **The Action for everyone:** once the repository is public, `uses: manozcodes/vouch@main` works in any repository. Remove the "While this repository is private" paragraph from the README's GitHub Action section.

## 6. Invite people in

- [x] Open 5–10 real `good first issue`s so newcomers have somewhere to start. Candidates from known gaps:
  - ecosystem packs for Scala, C/C++, Haskell, Zig, Lua, Clojure;
  - Windows support in CI (`git diff --no-index /dev/null` and path handling are untested there);
  - `/vouch confirm|dismiss` replies on PR comments, recorded as feedback by the Action;
  - a JSON Schema for contracts, for editor autocomplete;
  - an HTTP (remote) mode for `vouch mcp`, and listing it in MCP registries.
- [x] Add a short demo (GIF or asciinema) of `vouch new` → `vouch verify` to the top of the README.
- [x] Write up the backtest results as the launch post: what worked (packets named the real cause of 61% of reverts that stated one, against 0% for a control), and what didn't (no revert prediction). Link it from the README.
- [x] List the Action on the GitHub Marketplace, and tag Action releases (`v1`) so users can pin one. Listed as [Vouch for AI Code](https://github.com/marketplace/actions/vouch-for-ai-code).

## 7. Publish to npm

The CLI is ready to publish: `npm pack` builds a 3-file package (README, package.json, one bundled `dist/vouch.mjs`), and `.github/workflows/release.yml` publishes it with provenance when a version tag is pushed.

- [x] Create the `vouchdev` organisation on npmjs.com (Add organization), so `@vouchdev/cli` can be published.
- [x] Create an npm **automation** token that can publish to it, and add it as the `NPM_TOKEN` repository secret.
- [x] Tag the release and push the tag. The workflow checks the tag matches `packages/cli/package.json`, runs the full check, publishes, and creates the GitHub release:

```bash
git tag v0.6.0
git push origin v0.6.0
```

- [x] Check it from a clean machine: `npm install -g @vouchdev/cli && vouch --version`.
