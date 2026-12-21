#!/bin/bash
# Copies runner/ (the job-session rules, pinned HyperFrames skills and brand
# styles) into the Video-Studio-Runner project that Mission Control runs video
# jobs in, then commits it there. Job sessions get a git worktree of that
# project, so only committed files reach them.
#
# With a media host (job sessions on one Mac, media work on another: see
# runner/CLAUDE.md "Remote media host"), it also copies the same files to the
# media host's runner folder, at the same absolute path. Nothing is committed there.
#
# Usage: scripts/sync-runner.sh            (default target below)
#        RUNNER_DIR=/some/path scripts/sync-runner.sh
#        scripts/sync-runner.sh --media-host media-mac   (or VS_MEDIA_HOST=…)
set -euo pipefail

MEDIA_HOST="${VS_MEDIA_HOST:-}"
if [ "${1:-}" = "--media-host" ]; then MEDIA_HOST="${2:?--media-host needs a host}"; fi
[ "$MEDIA_HOST" = "local" ] && MEDIA_HOST=""

SRC="$(cd "$(dirname "$0")/.." && pwd)/runner/"
RUNNER_DIR="${RUNNER_DIR:-$HOME/Video-Studio-Runner}"

if [ ! -d "$RUNNER_DIR/.git" ]; then
  echo "Creating runner project at $RUNNER_DIR"
  mkdir -p "$RUNNER_DIR"
  git -C "$RUNNER_DIR" init -q -b main
  printf 'project:\n  name: Video-Studio-Runner\nevals:\n  folders: []\nquality_rules:\n  enabled: []\n  disabled: []\n' > "$RUNNER_DIR/.mission-control.yaml"
fi

# Mission Control writes its own hook settings and worktrees into .claude/;
# leave those alone. `worktrees*` also covers .claude/worktrees-local/, where
# job sessions' copies live too: --delete would empty them.
EXCLUDES=(
  --exclude '.git'
  --exclude '.mission-control.yaml'
  --exclude '.claude/worktrees*'
  --exclude '.claude/settings.json'
  --exclude '.claude/settings.local.json'
)
rsync -a --delete "${EXCLUDES[@]}" "$SRC" "$RUNNER_DIR/"

cd "$RUNNER_DIR"
git add -A
if git diff --cached --quiet; then
  echo "Runner already up to date."
else
  git commit -q -m "Sync runner from Video Studio $(git -C "$SRC/.." rev-parse --short HEAD 2>/dev/null || echo unknown)"
  echo "Runner updated: $(git rev-parse --short HEAD)"
fi

if [ -n "$MEDIA_HOST" ]; then
  # Quoted for the remote shell: the media host's rsync (2.6.9) splits an unquoted path at the space.
  sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
  SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10)
  "${SSH[@]}" "$MEDIA_HOST" "mkdir -p $(sq "$RUNNER_DIR")"
  rsync -a --delete "${EXCLUDES[@]}" -e "${SSH[*]}" "$SRC" "$MEDIA_HOST:$(sq "$RUNNER_DIR/")"
  echo "Runner copied to $MEDIA_HOST:$RUNNER_DIR"
fi
