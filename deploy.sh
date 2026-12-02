#!/usr/bin/env bash
# Usage: ./deploy.sh "what changed"
# Pushes to Apps Script, redeploys the production web app (same URL), commits + pushes to GitHub.
set -euo pipefail
cd "$(dirname "$0")"
MSG="${1:?usage: ./deploy.sh \"message\"}"
DEPLOY_ID=AKfycbwO-l0_SHLjh7mWaKIC2Ot2mis8NnCXP6551Eb9OvgpvqA0gmoAKHaTeQOtix5VpDf8
FILES="Code.js index.html Tour.html appsscript.json" # same allow-list as .claspignore

# Stop if someone edited in the online Apps Script editor since the last deploy: the online copy must
# equal the last committed version (git HEAD), or this push would silently overwrite their edit.
check_online_matches_git() {
  local tmp; tmp=$(mktemp -d)
  cp .clasp.json "$tmp/"
  (cd "$tmp" && clasp pull >/dev/null)
  local changed=""
  for f in $FILES; do
    git show "HEAD:$f" | diff -q - "$tmp/$f" >/dev/null 2>&1 || changed="$changed $f"
  done
  rm -rf "$tmp"
  if [ -n "$changed" ]; then
    echo "STOPPED: changed in the online Apps Script editor since the last deploy:$changed" >&2
    echo "Nothing was pushed. Merge those edits first (clasp pull into a scratch folder and diff)." >&2
    return 1
  fi
  echo "Online editor copy matches the last deploy: OK"
}

check_online_matches_git
clasp push -f
clasp deploy -i "$DEPLOY_ID" -d "$MSG"
git add -A
git commit -m "$MSG" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" || echo "nothing to commit"
git push -u origin main
