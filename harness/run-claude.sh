#!/usr/bin/env bash
# Runs Claude Code once, isolated, with only the given skills loaded.
#
# Usage: run-claude.sh <skills-root> <prompt-file> <out-dir>
#
# <skills-root> holds .claude-plugin/plugin.json and one directory per skill
# (the layout of the Dex repository's skills/). <out-dir> receives
# transcript.jsonl, stderr.log, meta.json, and workspace/.

source "$(dirname "$0")/lib.sh"

[ $# -eq 3 ] || die "usage: run-claude.sh <skills-root> <prompt-file> <out-dir>"
SKILLS_ROOT="$(cd "$1" && pwd)"
PROMPT_FILE="$2"
OUT_DIR="$3"
require_dir "$SKILLS_ROOT"
require_file "$PROMPT_FILE"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

TOKEN="$(load_claude_token)"
WORK="$(mktemp -d /tmp/dexskills-claude.XXXXXX)"
RUN="$WORK/run"; CONFIG="$WORK/config"; FAKE_HOME="$WORK/home"; PLUGIN="$WORK/plugin"
mkdir -p "$RUN" "$CONFIG" "$FAKE_HOME"
stage_claude_plugin "$SKILLS_ROOT" "$PLUGIN"
write_claude_settings "$WORK/settings.json"
stage_services_doc "$RUN"
isolated_env "$FAKE_HOME"

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STATUS=0
(
  cd "$RUN"
  run_with_timeout "$RUN_TIMEOUT_SECONDS" "${ISOLATED_ENV[@]}" \
    "CLAUDE_CONFIG_DIR=$CONFIG" \
    "CLAUDE_CODE_OAUTH_TOKEN=$TOKEN" \
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1" \
    "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1" \
    "$CLAUDE_BIN" -p "$(prompt_text "$PROMPT_FILE")" \
      --model "$CLAUDE_MODEL" --effort "$CLAUDE_EFFORT" \
      --plugin-dir "$PLUGIN" \
      --setting-sources project \
      --settings "$WORK/settings.json" \
      --permission-mode bypassPermissions \
      --output-format stream-json --verbose \
      < /dev/null > "$OUT_DIR/transcript.jsonl" 2> "$OUT_DIR/stderr.log"
) || STATUS=$?
FINISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

collect_workspace "$RUN" "$OUT_DIR"

# The init event is the objective record of what this session loaded.
jq -s \
  --arg agent claude --arg model "$CLAUDE_MODEL" --arg effort "$CLAUDE_EFFORT" \
  --arg skills_root "$SKILLS_ROOT" --arg prompt_file "$PROMPT_FILE" \
  --arg started "$STARTED_AT" --arg finished "$FINISHED_AT" \
  --argjson exit_status "$STATUS" --argjson timeout "$RUN_TIMEOUT_SECONDS" '
  (map(select(.type == "system" and .subtype == "init")) | first) as $init
  | {
      agent: $agent, model: $model, effort: $effort,
      resolved_model: ($init.model // null),
      skills_root: $skills_root, prompt_file: $prompt_file,
      started_at: $started, finished_at: $finished,
      exit_status: $exit_status, timed_out: ($exit_status == 143), timeout_seconds: $timeout,
      loaded_skills: ($init.skills // []),
      loaded_plugins: [($init.plugins // [])[] | .name],
      memory_paths: ($init.memory_paths // null),
      hook_events: (map(select(.type == "system" and ((.subtype // "") | test("hook")))) | length),
      result: ((map(select(.type == "result")) | last | .result) // null),
      usage: ((map(select(.type == "result")) | last | .usage) // null),
      total_cost_usd: ((map(select(.type == "result")) | last | .total_cost_usd) // null),
      num_turns: ((map(select(.type == "result")) | last | .num_turns) // null)
    }' "$OUT_DIR/transcript.jsonl" > "$OUT_DIR/meta.json"

remove_work_dir "$WORK"
echo "claude run finished: exit=$STATUS out=$OUT_DIR"
exit "$STATUS"
