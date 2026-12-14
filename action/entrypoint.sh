#!/usr/bin/env bash
# Entry point of the GitHub Action (see action.yml): runs boardatlas inside the KiCad image.
# Arguments: project, output, title, version label, render, standins, checks, compare, changes, 3d.
set -euo pipefail

project="$1" output="$2" title="${3:-}" label="${4:-}" render="${5:-true}" standins="${6:-true}"
checks="${7:-true}" compare="${8:-}" changes="${9:-}" view3d="${10:-true}"

# kicad-cli wants a user configuration; start from the image's default one
mkdir -p "$HOME/.config"
cp -r /home/kicad/.config/kicad "$HOME/.config/" 2>/dev/null || true

# the checked-out workspace belongs to another user; let git describe read it
git config --global --add safe.directory "${GITHUB_WORKSPACE:-$PWD}" || true

args=("$project" -o "$output")
if [ -n "$title" ]; then args+=(--title "$title"); fi
if [ -n "$label" ]; then args+=(--version-label "$label"); fi
if [ "$render" = "false" ]; then args+=(--no-render); fi
if [ "$standins" = "false" ]; then args+=(--no-standins); fi
if [ "$checks" = "false" ]; then args+=(--no-checks); fi
if [ "$view3d" = "false" ]; then args+=(--no-3d); fi
if [ -n "$compare" ]; then args+=(--compare "$compare"); fi
if [ -n "$changes" ]; then args+=(--changes "$changes"); fi

python3 -m boardatlas "${args[@]}"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "file=$output" >> "$GITHUB_OUTPUT"
fi
