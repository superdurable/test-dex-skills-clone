#!/usr/bin/env bash
# Runs Codex once, isolated, with only the given skills loaded.
#
# Usage: run-codex.sh <skills-root> <prompt-file> <out-dir>
#
# <skills-root> holds one directory per skill (the layout of the Dex
# repository's skills/). <out-dir> receives transcript.jsonl, stderr.log,
# meta.json, and workspace/.
#
# Set CODEX_SANDBOX=read-only for runs that must not write (canaries).

source "$(dirname "$0")/lib.sh"

[ $# -eq 3 ] || die "usage: run-codex.sh <skills-root> <prompt-file> <out-dir>"
SKILLS_ROOT="$(cd "$1" && pwd)"
PROMPT_FILE="$2"
OUT_DIR="$3"
require_dir "$SKILLS_ROOT"
require_file "$PROMPT_FILE"
require_file "$REAL_HOME/.codex/auth.json"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
CODEX_SANDBOX="${CODEX_SANDBOX:-workspace-write}"

WORK="$(mktemp -d /tmp/dexskills-codex.XXXXXX)"
RUN="$WORK/run"; CODEX_HOME_DIR="$WORK/codex-home"
# The fake HOME lives inside the workspace, so the workspace-write sandbox
# lets toolchains write their caches (Go modules, npm, uv, cargo, Maven).
FAKE_HOME="$RUN/.home"
mkdir -p "$RUN" "$CODEX_HOME_DIR" "$FAKE_HOME"
cp "$REAL_HOME/.codex/auth.json" "$CODEX_HOME_DIR/auth.json"
chmod 600 "$CODEX_HOME_DIR/auth.json"
write_codex_config "$CODEX_HOME_DIR"
stage_codex_skills "$SKILLS_ROOT" "$RUN"
stage_services_doc "$RUN"
isolated_env "$FAKE_HOME"

SANDBOX_ARGS=(-s "$CODEX_SANDBOX")
if [ "$CODEX_SANDBOX" = "workspace-write" ]; then
  SANDBOX_ARGS+=(-c sandbox_workspace_write.network_access=true)
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STATUS=0
(
  cd "$RUN"
  run_with_timeout "$RUN_TIMEOUT_SECONDS" "${ISOLATED_ENV[@]}" \
    "CODEX_HOME=$CODEX_HOME_DIR" \
    "$CODEX_BIN" exec --skip-git-repo-check --json "${SANDBOX_ARGS[@]}" \
      -C "$RUN" "$(prompt_text "$PROMPT_FILE")" \
      < /dev/null > "$OUT_DIR/transcript.jsonl" 2> "$OUT_DIR/stderr.log"
) || STATUS=$?
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# What Codex installed into its fresh home is the objective record of
# bundled skills and synced plugins.
BUNDLED="$(ls -1 "$CODEX_HOME_DIR/skills/.system" 2>/dev/null | sort || true)"
PLUGINS_PRESENT=false
if [ -d "$CODEX_HOME_DIR/plugins" ]; then PLUGINS_PRESENT=true; fi
STAGED="$(ls -1 "$RUN/.agents/skills" 2>/dev/null | sort || true)"

collect_workspace "$RUN" "$OUT_DIR"

jq -s \
  --arg agent codex --arg model "$CODEX_MODEL" --arg effort "$CODEX_EFFORT" \
  --arg skills_root "$SKILLS_ROOT" --arg prompt_file "$PROMPT_FILE" \
  --arg started "$STARTED_AT" --arg finished "$FINISHED_AT" \
  --arg bundled "$BUNDLED" --arg staged "$STAGED" --arg sandbox "$CODEX_SANDBOX" \
  --argjson plugins_present "$PLUGINS_PRESENT" \
  --argjson exit_status "$STATUS" --argjson timeout "$RUN_TIMEOUT_SECONDS" '
  {
    agent: $agent, model: $model, effort: $effort, sandbox: $sandbox,
    skills_root: $skills_root, prompt_file: $prompt_file,
    started_at: $started, finished_at: $finished,
    exit_status: $exit_status, timed_out: ($exit_status == 143), timeout_seconds: $timeout,
    staged_skills: ($staged | split("\n") | map(select(. != ""))),
    bundled_system_skills_installed: ($bundled | split("\n") | map(select(. != ""))),
    plugins_dir_present: $plugins_present,
    result: ((map(select(.type == "item.completed" and .item.type == "agent_message")) | last | .item.text) // null),
    usage: ((map(select(.type == "turn.completed") | .usage | objects) | last) // null)
  }' "$OUT_DIR/transcript.jsonl" > "$OUT_DIR/meta.json"

remove_work_dir "$WORK"
echo "codex run finished: exit=$STATUS out=$OUT_DIR"
exit "$STATUS"
