#!/usr/bin/env bash
# Fan the ArdieWorks harness (agents, skills, hooks, the hooks block of
# settings.json, and the marked blocks of CLAUDE.md) out to existing app repos.
#
# DRY RUN BY DEFAULT: clones each repo to a temp folder, applies the harness
# there, and prints what would change. Nothing is pushed.
#
#   ./scripts/sync-agents.sh                    # dry run, every app repo
#   ./scripts/sync-agents.sh --repo svg-maker-app   # dry run, one repo
#   ./scripts/sync-agents.sh --repo svg-maker-app --apply
#   ./scripts/sync-agents.sh --local ~/code/svg-maker-app   # local checkout, no push
#
# --apply opens one PR per repo on a fresh branch (never pushes to main), so
# each repo still goes branch -> PR -> preview -> merge.
#
# Targets are discovered, not hardcoded: every non-archived repo owned by
# $OWNER that has a .claude/agents/ folder, minus scripts/sync-agents.exclude.
# Needs: git, node, and the GitHub CLI (gh) signed in, for everything but --local.
# What it may change in a repo is spelled out in scripts/lib/apply-harness.mjs.

set -euo pipefail

HQ="$(cd "$(dirname "$0")/.." && pwd)"
OWNER="${OWNER:-ardiejohnson}"
APPLY=0; ONLY=""; LOCAL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --repo) ONLY="${2:?--repo needs a name}"; shift ;;
    --local) LOCAL="${2:?--local needs a path}"; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ -n "$LOCAL" ]; then
  echo "== $LOCAL (local checkout; edits files in place, no commit, no push)"
  node "$HQ/scripts/lib/apply-harness.mjs" "$LOCAL"
  echo "Review with: git -C \"$LOCAL\" diff"
  exit 0
fi

command -v gh >/dev/null || { echo "error: needs the GitHub CLI (gh), signed in" >&2; exit 1; }

EXCLUDE_FILE="$HQ/scripts/sync-agents.exclude"
excluded() { grep -qxF "$1" <(grep -v '^\s*#' "$EXCLUDE_FILE" 2>/dev/null | sed 's/\s*$//'); }

if [ -n "$ONLY" ]; then
  REPOS="$ONLY"
else
  REPOS="$(gh repo list "$OWNER" --no-archived --limit 300 --json name -q '.[].name' | sort)"
fi

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
BRANCH="ardieworks-sync-$(date +%Y%m%d)"
HQ_SHA="$(git -C "$HQ" rev-parse --short HEAD 2>/dev/null || echo unknown)"
changed=0; same=0; skipped=0

for repo in $REPOS; do
  if excluded "$repo"; then skipped=$((skipped+1)); continue; fi
  # Discovery rule: only repos that already carry the agency.
  if ! gh api "repos/$OWNER/$repo/contents/.claude/agents" --silent 2>/dev/null; then
    [ -n "$ONLY" ] && echo "== $repo: no .claude/agents/ folder, so it isn't an ArdieWorks app repo. Skipping."
    skipped=$((skipped+1)); continue
  fi
  dir="$WORK/$repo"
  gh repo clone "$OWNER/$repo" "$dir" -- --depth 1 --quiet >/dev/null 2>&1 \
    || { echo "== $repo: clone failed, skipping"; skipped=$((skipped+1)); continue; }
  out="$(node "$HQ/scripts/lib/apply-harness.mjs" "$dir")"
  if [ -z "$(git -C "$dir" status --porcelain)" ]; then
    same=$((same+1)); [ -n "$ONLY" ] && echo "== $repo: already current"
    continue
  fi
  changed=$((changed+1))
  echo "== $repo"
  echo "$out"
  git -C "$dir" --no-pager diff --stat | tail -1
  if [ "$APPLY" = 1 ]; then
    git -C "$dir" checkout -q -b "$BRANCH"
    git -C "$dir" add -A
    git -C "$dir" commit -q -m "Sync ArdieWorks harness (ardieworks@$HQ_SHA)"
    git -C "$dir" push -q -u origin "$BRANCH"
    gh pr create --repo "$OWNER/$repo" --base main --head "$BRANCH" \
      --title "Sync ArdieWorks harness" \
      --body "Automated sync from ardiejohnson/ardieworks@$HQ_SHA: agents, skills, guardrail hooks, the hooks block of .claude/settings.json, and the marked ardieworks blocks of CLAUDE.md. App code and per-repo permissions are untouched. Check the Vercel preview, then merge." \
      || echo "   (PR not opened; branch $BRANCH was pushed)"
  fi
done

echo
echo "Summary: $changed would change, $same already current, $skipped skipped."
[ "$APPLY" = 1 ] || echo "Dry run only. Add --apply (ideally with --repo first) to open PRs."
