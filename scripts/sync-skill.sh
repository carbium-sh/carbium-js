#!/usr/bin/env bash
# Copies the carbium-solana-api skill of github.com/carbium-sh/skills into the Antigravity plugin, as released at REF.
# Usage: scripts/sync-skill.sh [--check]   (--check changes nothing and exits 1 when the copy differs)
# To take a newer release, change REF and run it.
set -euo pipefail

REF=v0.1.19
skill=skills/carbium-solana-api
copy="$(dirname "$0")/../plugins/carbium/$skill"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git -c advice.detachedHead=false clone -q --depth 1 --branch "$REF" https://github.com/carbium-sh/skills "$tmp/skills"
from="$tmp/skills/plugins/carbium/$skill"
[ -f "$from/SKILL.md" ] || { echo "sync-skill: $REF has no $skill" >&2; exit 2; }

if [ "${1:-}" = --check ]; then
  diff -r "$from" "$copy" || { echo "sync-skill: the copy differs from carbium-sh/skills $REF; run scripts/sync-skill.sh" >&2; exit 1; }
  echo "sync-skill: the copy equals carbium-sh/skills $REF"
else
  rm -rf "$copy"
  mkdir -p "$(dirname "$copy")"
  cp -R "$from" "$copy"
fi
