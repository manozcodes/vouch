#!/usr/bin/env bash
# Fails if any non-merge commit in BASE..HEAD lacks a "Signed-off-by:" line (the DCO).
# Bots that can't sign off (Dependabot) are skipped.
# Usage: scripts/check-dco.sh <base-sha> <head-sha>
set -euo pipefail
base="$1"
head="$2"
missing=0
while IFS= read -r sha; do
  author_email=$(git log -1 --format='%ae' "$sha")
  case "$author_email" in
    *dependabot*|*github-actions*) continue ;;
  esac
  if ! git log -1 --format='%B' "$sha" | grep -qiE '^Signed-off-by: .+ <.+>$'; then
    echo "::error::Commit $(git log -1 --format='%h %s' "$sha") has no Signed-off-by line."
    missing=1
  fi
done < <(git rev-list --no-merges "$base..$head")

if [ "$missing" -ne 0 ]; then
  cat <<'EOF'

Vouch uses the Developer Certificate of Origin (https://developercertificate.org):
each commit needs a "Signed-off-by: Your Name <you@example.com>" line.

To fix the commits in this pull request:
  git rebase --signoff origin/main
  git push --force-with-lease

Next time, commit with:  git commit -s
EOF
  exit 1
fi
echo "All commits are signed off."
