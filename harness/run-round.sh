#!/usr/bin/env bash
# Runs one test round: the isolation check, then every (agent, case, language,
# repeat) job in parallel, then copies the kept artifacts into runs/.
#
# Usage: run-round.sh <round-name> <skills-label> <case-id> [<case-id> ...]
#
# Environment:
#   AGENTS    agents to run (default "claude codex")
#   LANGS     languages to run (default: every PROMPT.<lang>.md of each case)
#   REPEATS   runs per job (default 1)
#   PARALLEL  concurrent runs (default 3)
#   RUN_LABEL output label (default: the skills label); one per arm of a two-arm round
#   ARM_NOTE_FILE  note appended to every case prompt (default none); see README
#
# Full outputs, transcripts included, stay in /tmp/dexskills-rounds/<round>/<run-label>/.
# runs/<round>/<run-label>/ keeps workspace/, meta.json, audit.json, objective.json.

source "$(dirname "$0")/lib.sh"

[ $# -ge 3 ] || die "usage: run-round.sh <round-name> <skills-label> <case-id> [<case-id> ...]"
ROUND="$1"; LABEL="$2"; shift 2
REPO="$(cd "$HARNESS_DIR/.." && pwd)"
AGENTS="${AGENTS:-claude codex}"
REPEATS="${REPEATS:-1}"
PARALLEL="${PARALLEL:-3}"
RUN_LABEL="${RUN_LABEL:-$LABEL}"
# Job lines go through xargs, so each name must be one safe path segment.
for name in "$ROUND" "$LABEL" "$RUN_LABEL"; do
  printf '%s' "$name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' \
    || die "'$name' must match ^[A-Za-z0-9][A-Za-z0-9._-]*\$"
done
ROUND_DIR="/tmp/dexskills-rounds/$ROUND/$RUN_LABEL"
KEEP_DIR="$REPO/runs/$ROUND/$RUN_LABEL"
require_dir "$REPO/skills/$LABEL"
if [ -n "${ARM_NOTE_FILE:-}" ]; then require_file "$ARM_NOTE_FILE"; fi

# The arms of a two-arm round must run the same dexcli and dex-server-zd, and
# the result-loss check needs both to accept the injection flags.
if [ -n "${DEXCLI_DIR:-}" ]; then
  case "$DEXCLI_DIR" in /*) ;; *) die "DEXCLI_DIR must be an absolute path" ;; esac
  [ -x "$DEXCLI_DIR/dex-server-zd" ] || die "no dex-server-zd next to dexcli in DEXCLI_DIR=$DEXCLI_DIR"
  # Capture help first: grep -q exits early, and the writer's SIGPIPE fails the pipe under pipefail.
  dexcli_help="$("$DEXCLI_DIR/dexcli" dev -h 2>&1 || true)"
  zd_help="$("$DEXCLI_DIR/dex-server-zd" dev --help 2>&1 || true)"
  grep -q -- 'inject-step-result-loss' <<<"$dexcli_help" \
    || die "$DEXCLI_DIR/dexcli dev does not accept -inject-step-result-loss"
  grep -q -- 'inject-step-result-loss' <<<"$zd_help" \
    || die "$DEXCLI_DIR/dex-server-zd dev does not accept --inject-step-result-loss"
  echo "== DEXCLI_DIR=$DEXCLI_DIR: dexcli and dex-server-zd accept the result-loss flags"
elif [ -n "${ARM_NOTE_FILE:-}" ]; then
  die "ARM_NOTE_FILE needs DEXCLI_DIR; export the same DEXCLI_DIR for both arms"
fi

# A reused label would mix old and new jobs; mkdir without -p refuses it atomically.
mkdir -p "$(dirname "$ROUND_DIR")" "$(dirname "$KEEP_DIR")"
mkdir "$KEEP_DIR" 2>/dev/null || die "runs/$ROUND/$RUN_LABEL already exists; pick a new RUN_LABEL or round"
mkdir "$ROUND_DIR" 2>/dev/null || { rmdir "$KEEP_DIR"; die "$ROUND_DIR already exists; pick a new RUN_LABEL or round"; }
if [ -n "${ARM_NOTE_FILE:-}" ]; then
  export ARM_NOTE_FILE
  cp "$ARM_NOTE_FILE" "$KEEP_DIR/arm-note.md"
fi

DOCS_URL_IN_SNAPSHOT="$(sed -n 's/^docs url: \([^ ]*\).*/\1/p' "$REPO/skills/$LABEL/SOURCE" | head -1)"
if [ -n "$DOCS_URL_IN_SNAPSHOT" ]; then
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "$DOCS_URL_IN_SNAPSHOT/reference/web/flow-visualization/" || true)"
  [ "$CODE" = "200" ] || die "skills/$LABEL points at local docs $DOCS_URL_IN_SNAPSHOT, which answer '$CODE'; start serve-docs.sh first"
  echo "== local docs OK at $DOCS_URL_IN_SNAPSHOT"
fi

DEXCLI_USED="$( (PATH="${DEXCLI_DIR:+$DEXCLI_DIR:}$PATH" dexcli version) 2>&1 | head -1)"
echo "== dexcli: $DEXCLI_USED"
mkdir -p "$KEEP_DIR"
echo "$DEXCLI_USED" > "$KEEP_DIR/dexcli-version.txt"

echo "== isolation check for skills/$LABEL"
if ! LOG_DIR="$ROUND_DIR/isolation-check" "$HARNESS_DIR/check-isolation.sh" "$REPO/skills/$LABEL"; then
  die "isolation check failed; not running the round"
fi
mkdir -p "$KEEP_DIR/isolation-check"
cp "$ROUND_DIR/isolation-check/summary.txt" "$KEEP_DIR/isolation-check/summary.txt"

JOBS="$ROUND_DIR/jobs.txt"
: > "$JOBS"
for case_id in "$@"; do
  require_dir "$REPO/cases/$case_id"
  langs="${LANGS:-}"
  if [ -z "$langs" ]; then
    langs="$(cd "$REPO/cases/$case_id" && ls PROMPT.*.md | sed -E 's/^PROMPT\.(.*)\.md$/\1/' | tr '\n' ' ')"
  fi
  for lang in $langs; do
    [ -f "$REPO/cases/$case_id/PROMPT.$lang.md" ] || continue
    for agent in $AGENTS; do
      n=1
      while [ "$n" -le "$REPEATS" ]; do
        echo "$ROUND_DIR $LABEL $agent $case_id $lang $n" >> "$JOBS"
        n=$((n + 1))
      done
    done
  done
done
echo "== $(wc -l < "$JOBS" | tr -d ' ') jobs, $PARALLEL in parallel; full outputs in $ROUND_DIR"
xargs -P "$PARALLEL" -L 1 "$HARNESS_DIR/run-one.sh" < "$JOBS"

echo "== stopping leftover dexcli processes that agents started in /tmp/dexskills-*"
for pid in $(pgrep -x dexcli 2>/dev/null || true); do
  cwd="$(lsof -a -d cwd -p "$pid" -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  case "$cwd" in
    /tmp/dexskills-*|/private/tmp/dexskills-*) echo "kill dexcli pid $pid (cwd $cwd)"; kill "$pid" 2>/dev/null || true ;;
  esac
done

echo "== copying kept artifacts to runs/$ROUND/$RUN_LABEL"
(cd "$ROUND_DIR" && find . -mindepth 3 -maxdepth 3 -type d) | while read -r job; do
  mkdir -p "$KEEP_DIR/$job"
  for f in meta.json audit.json objective.json reads.json services-log.jsonl services-summary.json; do
    if [ -f "$ROUND_DIR/$job/$f" ]; then cp "$ROUND_DIR/$job/$f" "$KEEP_DIR/$job/$f"; fi
  done
  if [ -d "$ROUND_DIR/$job/workspace" ]; then rsync -a "$ROUND_DIR/$job/workspace/" "$KEEP_DIR/$job/workspace/"; fi
done

echo "== summary"
find "$KEEP_DIR" -name meta.json | sort | while read -r meta; do
  dir="$(dirname "$meta")"
  printf '%-60s exit=%s timed_out=%s audit=%s compile=%s patterns_md=%s\n' "${dir#$KEEP_DIR/}" \
    "$(jq -r '.exit_status' "$meta")" "$(jq -r '.timed_out' "$meta")" \
    "$(jq -r '.verdict // "-"' "$dir/audit.json" 2>/dev/null || echo -)" \
    "$(jq -r '.compile // "-"' "$dir/objective.json" 2>/dev/null || echo -)" \
    "$(jq -r 'if has("read_patterns_md") then .read_patterns_md else "-" end' "$dir/reads.json" 2>/dev/null || echo -)"
done | tee "$KEEP_DIR/summary.txt"
