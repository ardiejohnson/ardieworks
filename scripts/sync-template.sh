#!/usr/bin/env bash
# Sync the canonical ArdieWorks agency into the app-template repo, so every
# future app is born with the current agents, skills, conventions, CI check,
# permissions allowlist, and HomeButton baked in.
#
# Usage:  ./scripts/sync-template.sh /path/to/app-template-checkout
# Then review the diff in app-template, commit on a branch, and PR as usual.
# (The sync-template GitHub Action runs this automatically on pushes to main
# when the TEMPLATE_SYNC_TOKEN secret is configured — see the workflow file.)

set -euo pipefail

TEMPLATE="${1:?Usage: sync-template.sh /path/to/app-template-checkout}"
HQ="$(cd "$(dirname "$0")/.." && pwd)"

[ -d "$TEMPLATE/.git" ] || { echo "error: $TEMPLATE is not a git checkout"; exit 1; }

# Agents + conventions
mkdir -p "$TEMPLATE/.claude/agents"
cp "$HQ"/plugins/ardieworks/agents/*.md "$TEMPLATE/.claude/agents/"
cp "$HQ/CLAUDE.md" "$TEMPLATE/CLAUDE.md"

# Skills (web sessions in app repos need these too). Copy each skill directory
# whole — a skill may carry references/ and assets/ alongside SKILL.md, and
# copying only SKILL.md would silently ship it with its supporting files missing.
mkdir -p "$TEMPLATE/.claude/skills"
for skill in "$HQ"/plugins/ardieworks/skills/*/; do
  [ -d "$skill" ] || continue
  name="$(basename "$skill")"
  rm -rf "$TEMPLATE/.claude/skills/$name"
  cp -R "$skill" "$TEMPLATE/.claude/skills/$name"
done

# Guardrail hooks (guard + stop check). settings.json below points at these.
mkdir -p "$TEMPLATE/.claude/hooks"
cp "$HQ"/plugins/ardieworks/hooks/*.mjs "$TEMPLATE/.claude/hooks/"

# Permissions allowlist + hooks block (fewer prompts, same guardrails)
cp "$HQ/template/.claude/settings.json" "$TEMPLATE/.claude/settings.json"

# CI check — makes "checks are green" enforceable on every PR
mkdir -p "$TEMPLATE/.github/workflows"
cp "$HQ/template/.github/workflows/ci.yml" "$TEMPLATE/.github/workflows/ci.yml"

# The portfolio-standard back-to-home pill, as real files
mkdir -p "$TEMPLATE/src"
cp "$HQ/template/src/HomeButton.tsx" "$TEMPLATE/src/HomeButton.tsx"
cp "$HQ/template/home-button.html" "$TEMPLATE/home-button.html"

echo "Synced agents + skills + hooks + CLAUDE.md + settings + CI + HomeButton -> $TEMPLATE"
echo "Next: cd $TEMPLATE && git checkout -b sync-ardieworks && git diff"
