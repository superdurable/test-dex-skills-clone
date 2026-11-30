#!/usr/bin/env bash
# Runs one job of a round: one agent on one case prompt, then the leak audit
# and the objective checks. Called by run-round.sh through xargs.
#
# Usage: run-one.sh <round-dir> <skills-label> <agent> <case-id> <lang> <repeat>
#
# Full output (with transcript) goes to <round-dir>/<case>/<lang>/<agent>-<n>/.
# <round-dir> is under /tmp; run-round.sh copies the kept artifacts into runs/.

source "$(dirname "$0")/lib.sh"

[ $# -eq 6 ] || die "usage: run-one.sh <round-dir> <skills-label> <agent> <case-id> <lang> <repeat>"
ROUND_DIR="$1"; LABEL="$2"; AGENT="$3"; CASE_ID="$4"; LANG_ID="$5"; REPEAT="$6"
REPO="$(cd "$HARNESS_DIR/.." && pwd)"
CASE_DIR="$REPO/cases/$CASE_ID"
PROMPT="$CASE_DIR/PROMPT.$LANG_ID.md"
SKILLS="$REPO/skills/$LABEL"
OUT="$ROUND_DIR/$CASE_ID/$LANG_ID/$AGENT-$REPEAT"
require_file "$PROMPT"
require_dir "$SKILLS"
if [ -n "${ARM_NOTE_FILE:-}" ]; then require_file "$ARM_NOTE_FILE"; fi
# Read before the agent runs, so nothing the run does can change which examples count as copies.
DEX_EXAMPLES_COMMIT="$(sed -n 's/^commit: //p' "$SKILLS/SOURCE" 2>/dev/null | head -1)"
printf '%s' "$DEX_EXAMPLES_COMMIT" | grep -Eqx '[0-9a-f]{40}' \
  || die "no full commit OID in $SKILLS/SOURCE: '$DEX_EXAMPLES_COMMIT'"
mkdir -p "$OUT"

echo "start  $AGENT $CASE_ID $LANG_ID #$REPEAT"
export APPEND_RUN_NOTE=1
# One mock-services server per job: its log belongs to this run only.
trap 'stop_mock_services "$OUT"' EXIT
if [ -f "$CASE_DIR/services.json" ]; then start_mock_services "$CASE_DIR/services.json"; fi
STATUS=0
"$HARNESS_DIR/run-$AGENT.sh" "$SKILLS" "$PROMPT" "$OUT" > "$OUT/runner.log" 2>&1 || STATUS=$?
stop_mock_services "$OUT"

PATTERNS=("$HARNESS_DIR/leak-patterns-common.txt")
if [ -f "$CASE_DIR/leak-patterns.txt" ]; then PATTERNS+=("$CASE_DIR/leak-patterns.txt"); fi
"$HARNESS_DIR/audit-leaks.py" "$OUT/transcript.jsonl" "${PATTERNS[@]}" > "$OUT/audit.json" 2>&1 || true
"$HARNESS_DIR/extract-reads.py" "$OUT/transcript.jsonl" > "$OUT/reads.json" 2>/dev/null || true

if [ -x "$HARNESS_DIR/objective-checks.sh" ]; then
  # The prompt without a language lets the agent choose; checks detect it.
  CHECK_LANG="$LANG_ID"
  if [ "$LANG_ID" = "unspecified" ]; then CHECK_LANG="auto"; fi
  # Examples copied verbatim from the snapshot's Dex commit are skipped by visualize.
  DEX_EXAMPLES_COMMIT="$DEX_EXAMPLES_COMMIT" "$HARNESS_DIR/objective-checks.sh" "$OUT/workspace" "$CHECK_LANG" > "$OUT/objective.json" 2> "$OUT/objective.log" || true
fi

echo "done   $AGENT $CASE_ID $LANG_ID #$REPEAT exit=$STATUS audit=$(jq -r '.verdict // "error"' "$OUT/audit.json" 2>/dev/null || echo error)"
