#!/bin/bash
# vs-remote: keeps a job folder in step between the machine a job session runs on and the media
# host, the machine that holds the job's media and does every heavy step (HyperFrames, ffmpeg,
# transcription, ElevenLabs). Both machines use the same absolute JOB_DIR (same user name), and all
# syncing starts from the session side: the media host never connects back.
#
# Usage:
#   vs-remote.sh pull   JOB_DIR                 media host -> here, light files only
#   vs-remote.sh push   JOB_DIR                 here -> media host, light files only
#   vs-remote.sh status JOB_DIR                 push, then replace status.json there atomically
#   vs-remote.sh run    JOB_DIR -- CMD [ARG…]   push, run CMD on the media host in JOB_DIR, pull
#   vs-remote.sh clean  JOB_DIR                 delete the copy HERE (never the media host's)
#   vs-remote.sh done   JOB_DIR                 status, then clean, in one step (the app ends the
#                                               session as soon as it sees stage "done", so a
#                                               separate clean afterwards may never run)
#
# Media host: $VS_MEDIA_HOST, else the one remembered in JOB_DIR/.vs-media-host (written the first
# time a command runs with $VS_MEDIA_HOST set), else a `MEDIA_HOST:` line in JOB_DIR/BRIEF.md.
# Empty or `local` = single-machine mode: pull/push/status/clean do nothing and `run` runs CMD here.
#
# `pull` also sweeps this side's finished copies: other jobs/<id> folders next to JOB_DIR that hold a
# .vs-media-host marker (only session-side copies have one; it is never synced) and whose status.json
# says done/cancelled, or that haven't changed in 3 days. The app ends a session as soon as it sees
# "done", so a job's own last-moment `done`/`clean` can't be relied on.
#
# Light files: everything except video/audio, any file over 25 MB, node_modules, .cache and the
# .v*-frames folders. Both directions use -u (a newer file on the receiving side is never
# overwritten) and never delete anything on the receiving side.
#
# `run` passes CMD's stdout, stderr and exit code through untouched (sync messages go to stderr).
# Leading NAME=value words set environment variables. For pipes or `&&`, pass `bash -c '…'`.
# On the media host the command gets Homebrew's PATH and the variables in
# ~/.config/video-studio/runner.env (never printed).
#
# Tests swap the tools with VS_SSH / VS_RSYNC.
set -uo pipefail

SSH_BIN="${VS_SSH:-ssh}"
RSYNC_BIN="${VS_RSYNC:-rsync}"
SSH_OPTS=(-o BatchMode=yes -o "ConnectTimeout=${VS_SSH_CONNECT_TIMEOUT:-10}" -o ServerAliveInterval=30 -o ServerAliveCountMax=6)

die() { echo "vs-remote: $*" >&2; exit 2; }
usage() { die "usage: vs-remote.sh pull|push|status|done|clean JOB_DIR | run JOB_DIR -- CMD [ARG…]"; }

# Single-quotes a word for a POSIX shell.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# *.mp4 -> *.[mM][pP]4 (rsync patterns are case-sensitive).
anycase() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" =~ [a-z] ]]; then out+="[$c$(printf '%s' "$c" | tr a-z A-Z)]"; else out+="$c"; fi
  done
  printf '%s' "$out"
}

MEDIA_EXTS=(mp4 mov m4v webm mkv avi wav mp3 m4a aac flac ogg)
FILTERS=(--max-size=25m --exclude=.vs-media-host --exclude=status.json.tmp --exclude='*.vs-tmp'
  --exclude=node_modules --exclude=.cache --exclude='.v*-frames')
for e in "${MEDIA_EXTS[@]}"; do FILTERS+=("--exclude=*.$(anycase "$e")"); done

cmd="${1:-}"; [ $# -ge 2 ] || usage
JOB_DIR="${2%/}"; shift 2
[[ "$JOB_DIR" == /* ]] || die "JOB_DIR must be an absolute path: $JOB_DIR"

resolve_host() {
  local h=""
  if [ -n "${VS_MEDIA_HOST:-}" ]; then
    h="$VS_MEDIA_HOST"
  elif [ -f "$JOB_DIR/.vs-media-host" ]; then
    h="$(head -n 1 "$JOB_DIR/.vs-media-host")"
  elif [ -f "$JOB_DIR/BRIEF.md" ]; then
    h="$(sed -n 's/^MEDIA_HOST:[[:space:]]*//p' "$JOB_DIR/BRIEF.md" | head -n 1)"
  fi
  h="$(printf '%s' "$h" | tr -d '[:space:]')"
  [ "$h" = "local" ] && h=""
  [ -z "$h" ] || [[ "$h" =~ ^[A-Za-z0-9._@-]+$ ]] || die "bad media host name: $h"
  printf '%s' "$h"
}
HOST="$(resolve_host)" || exit 2

if [ -n "$HOST" ]; then
  mkdir -p "$JOB_DIR" || die "can't create $JOB_DIR"
  # Remember the host so helpers that forget VS_MEDIA_HOST still go to the media host.
  [ -n "${VS_MEDIA_HOST:-}" ] && printf '%s\n' "$HOST" > "$JOB_DIR/.vs-media-host"
fi

RSH="$SSH_BIN ${SSH_OPTS[*]}"
REMOTE_DIR="$HOST:$(sq "$JOB_DIR/")"

pull() { "$RSYNC_BIN" -a -u "${FILTERS[@]}" -e "$RSH" "$REMOTE_DIR" "$JOB_DIR/" >&2 || { echo "vs-remote: pull from $HOST failed" >&2; return 1; }; }
push() { "$RSYNC_BIN" -a -u "${FILTERS[@]}" "$@" -e "$RSH" "$JOB_DIR/" "$REMOTE_DIR" >&2 || { echo "vs-remote: push to $HOST failed" >&2; return 1; }; }
remote() { "$SSH_BIN" "${SSH_OPTS[@]}" "$HOST" "bash -c $(sq "$1")"; }

ENV_SETUP='export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
if [ -f "$HOME/.config/video-studio/runner.env" ]; then set -a; . "$HOME/.config/video-studio/runner.env"; set +a; fi'

# Deletes the copy HERE. Only ever a job folder: <something>/jobs/<id>.
clean_here() {
  [ "$(basename "$(dirname "$JOB_DIR")")" = "jobs" ] || die "refusing to delete $JOB_DIR (not a jobs/<id> folder)"
  rm -rf "$JOB_DIR"
}

# Removes finished session-side copies next to JOB_DIR (see the header). Never fails the command.
sweep_here() {
  local jobs other
  jobs="$(dirname "$JOB_DIR")"
  [ "$(basename "$jobs")" = "jobs" ] || return 0
  for other in "$jobs"/*/; do
    other="${other%/}"
    [ "$other" = "$JOB_DIR" ] && continue
    [ -f "$other/.vs-media-host" ] || continue
    if grep -qE '"stage"[[:space:]]*:[[:space:]]*"(done|cancelled)"' "$other/status.json" 2>/dev/null \
      || [ -z "$(find "$other" -mtime -3 -print -quit 2>/dev/null)" ]; then
      rm -rf "$other" && echo "vs-remote: removed finished copy $other" >&2
    fi
  done
  return 0
}

case "$cmd" in
  pull)
    [ -z "$HOST" ] && exit 0
    sweep_here
    pull
    ;;
  push)
    [ -z "$HOST" ] && exit 0
    push
    ;;
  status|done)
    [ -f "$JOB_DIR/status.json" ] || die "no status.json in $JOB_DIR"
    [ -z "$HOST" ] && exit 0
    # The files status.json points at go first, so the app never sees a review it can't open.
    push --exclude=status.json || exit 1
    tmp="$JOB_DIR/status.json.vs-tmp"
    remote "cat > $(sq "$tmp") && mv -f $(sq "$tmp") $(sq "$JOB_DIR/status.json")" < "$JOB_DIR/status.json" \
      || { echo "vs-remote: writing status.json on $HOST failed" >&2; exit 1; }
    if [ "$cmd" = "done" ]; then clean_here; fi
    ;;
  run)
    [ "${1:-}" = "--" ] && shift
    [ $# -ge 1 ] || usage
    if [ -z "$HOST" ]; then
      cd "$JOB_DIR" || die "no such folder: $JOB_DIR"
      exec env "$@"
    fi
    push || exit 1
    line="exec env"
    for a in "$@"; do line+=" $(sq "$a")"; done
    remote "$ENV_SETUP
cd $(sq "$JOB_DIR") || exit 1
$line" < /dev/null
    rc=$?
    if ! pull; then [ "$rc" -eq 0 ] && rc=1; fi
    exit "$rc"
    ;;
  clean)
    [ -z "$HOST" ] && { echo "vs-remote: single-machine mode, nothing to clean" >&2; exit 0; }
    clean_here
    ;;
  *) usage ;;
esac
