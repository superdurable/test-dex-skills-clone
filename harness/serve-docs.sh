#!/usr/bin/env bash
# Serves a frozen copy of a built Dex docs site on 127.0.0.1, so a test round
# can point the skills at unmerged docs changes (see DOCS_URL in
# snapshot-skills.sh).
#
# Usage:
#   serve-docs.sh start <label> <docs-build-dir> <port>
#   serve-docs.sh stop <label>
#   serve-docs.sh check <label>
#
# <docs-build-dir> is the docs/build directory of a Dex worktree after
# `npm run build`. The copy lives in /tmp/dexskills-docs/<label>/site, with
# SOURCE (the worktree commit and docs tree hash) and the server pid.

source "$(dirname "$0")/lib.sh"

ACTION="${1:-}"; LABEL="${2:-}"
[ -n "$ACTION" ] && [ -n "$LABEL" ] || die "usage: serve-docs.sh start|stop|check <label> [<docs-build-dir> <port>]"
ROOT="/tmp/dexskills-docs/$LABEL"

server_running() {
  [ -f "$ROOT/pid" ] && kill -0 "$(cat "$ROOT/pid")" 2>/dev/null
}

case "$ACTION" in
  start)
    [ $# -eq 4 ] || die "usage: serve-docs.sh start <label> <docs-build-dir> <port>"
    BUILD="$(cd "$3" && pwd)"; PORT="$4"
    require_file "$BUILD/index.html"
    if server_running; then die "docs for $LABEL already served (pid $(cat "$ROOT/pid"))"; fi
    TREE="$(cd "$BUILD" && git rev-parse --show-toplevel)"
    mkdir -p "$ROOT"
    rsync -a --delete "$BUILD/" "$ROOT/site/"
    {
      echo "build dir: $BUILD"
      echo "commit: $(git -C "$TREE" rev-parse HEAD)"
      echo "docs tree: $(git -C "$TREE" rev-parse HEAD:docs)"
      echo "uncommitted docs files: $(git -C "$TREE" status --porcelain -- docs | grep -v '^?? docs/build' | wc -l | tr -d ' ')"
      echo "build time: $(stat -f '%Sm' "$BUILD")"
      echo "url: http://127.0.0.1:$PORT"
    } > "$ROOT/SOURCE"
    nohup python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$ROOT/site" \
      > "$ROOT/server.log" 2>&1 &
    echo $! > "$ROOT/pid"
    sleep 1
    "$0" check "$LABEL"
    cat "$ROOT/SOURCE"
    ;;
  stop)
    if server_running; then kill "$(cat "$ROOT/pid")"; fi
    rm -f "$ROOT/pid"
    echo "docs for $LABEL stopped"
    ;;
  check)
    server_running || die "docs for $LABEL are not served"
    URL="$(sed -n 's/^url: //p' "$ROOT/SOURCE")"
    CODE="$(curl -s -o /dev/null -w '%{http_code}' "$URL/reference/web/flow-visualization/")"
    [ "$CODE" = "200" ] || die "docs for $LABEL answer $CODE at $URL"
    echo "docs for $LABEL OK at $URL"
    ;;
  *) die "unknown action: $ACTION" ;;
esac
