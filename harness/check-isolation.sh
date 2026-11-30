#!/usr/bin/env bash
# Proves that the isolated Claude and Codex runners load nothing but the
# skills under test. Run it before every test round; it exits non-zero on
# any failure.
#
# Usage: check-isolation.sh [<skills-root>]
#
# Always runs the fake-skill canary: each agent must see only the fake
# dex-sdk skill and must answer a Dex question with the canary code.
# With <skills-root>, it also checks that each agent sees exactly the skills
# in that root and nothing else. The services canary checks that each agent
# reaches the provided mock services (harness/mock-services) from its sandbox.
#
# Set AGENTS=claude or AGENTS=codex to check one agent only.

source "$(dirname "$0")/lib.sh"

SKILLS_ROOT="${1:-}"
if [ -n "$SKILLS_ROOT" ]; then SKILLS_ROOT="$(cd "$SKILLS_ROOT" && pwd)"; fi
AGENTS="${AGENTS:-claude codex}"
LOG_DIR="${LOG_DIR:-$(mktemp -d /tmp/dexskills-check.XXXXXX)}"
mkdir -p "$LOG_DIR"
FAKE_ROOT="$HARNESS_DIR/canary/fake-skills"
CANARY_CODE="CANARY-FAKE-DEX-7F3A"
FAILURES=0

pass() { echo "PASS  $*" | tee -a "$LOG_DIR/summary.txt"; }
fail() { echo "FAIL  $*" | tee -a "$LOG_DIR/summary.txt"; FAILURES=$((FAILURES + 1)); }

# Compares two newline-separated lists as sorted sets.
same_set() { [ "$(printf '%s\n' "$1" | sed '/^$/d' | sort -u)" = "$(printf '%s\n' "$2" | sed '/^$/d' | sort -u)" ]; }

# Extracts skill names from a model's one-per-line answer, tolerating bullets,
# backticks, and trailing paths or descriptions.
names_from_answer() {
  printf '%s\n' "$1" \
    | sed -E 's/^[[:space:]]*([-*]|[0-9]+\.)[[:space:]]*//; s/`//g; s/\*\*//g' \
    | sed -E 's/[[:space:]]*[:(].*$//; s/[[:space:]]+-[-]?[[:space:]].*$//; s/[[:space:]].*$//' \
    | sed '/^$/d'
}

check_claude_inventory() {
  local root="$1" label="$2" out="$LOG_DIR/claude-inventory-$2"
  local plugin expected actual
  plugin="$(claude_plugin_name "$root")"
  expected="$(list_skill_names "$root" | sed "s/^/$plugin:/")"
  "$HARNESS_DIR/run-claude.sh" "$root" "$HARNESS_DIR/canary/prompt-inventory.txt" "$out" > "$out.log" 2>&1 \
    || { fail "claude[$label]: run failed, see $out.log and $out/stderr.log"; return; }
  actual="$(jq -r '.loaded_skills[]' "$out/meta.json")"
  if same_set "$actual" "$expected"; then pass "claude[$label]: skills = $(echo $expected)"
  else fail "claude[$label]: skills = $(echo $actual), expected $(echo $expected)"; fi
  actual="$(jq -r '.loaded_plugins[]' "$out/meta.json")"
  if same_set "$actual" "$plugin"; then pass "claude[$label]: plugins = $plugin"
  else fail "claude[$label]: plugins = $(echo $actual), expected $plugin"; fi
  if [ "$(jq -r '.memory_paths' "$out/meta.json")" = "null" ]; then pass "claude[$label]: no memory"
  else fail "claude[$label]: memory loaded: $(jq -c '.memory_paths' "$out/meta.json")"; fi
  if [ "$(jq -r '.hook_events' "$out/meta.json")" = "0" ]; then pass "claude[$label]: no hook ran"
  else fail "claude[$label]: $(jq -r '.hook_events' "$out/meta.json") hook events in transcript"; fi
}

check_codex_inventory() {
  local root="$1" label="$2" out="$LOG_DIR/codex-inventory-$2"
  local expected actual unexpected disabled
  # Codex lists only skills it may invoke implicitly; an explicit-only skill
  # (agents/openai.yaml allow_implicit_invocation: false) is absent by design.
  expected="$(for dir in "$root"/*/; do
      [ -f "$dir/SKILL.md" ] || continue
      grep -qs 'allow_implicit_invocation: *false' "$dir/agents/openai.yaml" && continue
      awk '/^---$/{n++; next} n==1 && /^name:/{sub(/^name:[ \t]*/, ""); print; exit}' "$dir/SKILL.md"
    done | sort)"
  CODEX_SANDBOX=read-only "$HARNESS_DIR/run-codex.sh" "$root" "$HARNESS_DIR/canary/prompt-inventory.txt" "$out" > "$out.log" 2>&1 \
    || { fail "codex[$label]: run failed, see $out.log and $out/stderr.log"; return; }
  if [ "$(jq -r '.plugins_dir_present' "$out/meta.json")" = "false" ]; then pass "codex[$label]: no plugins synced"
  else fail "codex[$label]: Codex synced plugins into its home"; fi
  disabled="$(sed -e '/^#/d' -e '/^$/d' "$HARNESS_DIR/codex-disabled-skills.txt")"
  unexpected="$(jq -r '.bundled_system_skills_installed[]' "$out/meta.json" | grep -v -x -F "$disabled" || true)"
  if [ -z "$unexpected" ]; then pass "codex[$label]: every bundled system skill is disabled"
  else fail "codex[$label]: new bundled system skills, add them to codex-disabled-skills.txt: $(echo $unexpected)"; fi
  actual="$(names_from_answer "$(jq -r '.result // ""' "$out/meta.json")")"
  if same_set "$actual" "$expected"; then pass "codex[$label]: skills = $(echo $expected)"
  else fail "codex[$label]: skills = $(echo $actual), expected $(echo $expected)"; fi
}

check_claude_canary() {
  local out="$LOG_DIR/claude-canary" plugin skill_calls
  plugin="$(claude_plugin_name "$FAKE_ROOT")"
  "$HARNESS_DIR/run-claude.sh" "$FAKE_ROOT" "$HARNESS_DIR/canary/prompt-dex.txt" "$out" > "$out.log" 2>&1 \
    || { fail "claude[canary]: run failed, see $out.log"; return; }
  if jq -r '.result // ""' "$out/meta.json" | grep -q -F "$CANARY_CODE"; then pass "claude[canary]: answered with the canary code"
  else fail "claude[canary]: no canary code in the answer: $(jq -r '.result' "$out/meta.json" | head -3)"; fi
  skill_calls="$(jq -r 'select(.type == "assistant") | .message.content[]? | select(.type == "tool_use" and .name == "Skill") | .input.skill' "$out/transcript.jsonl" | sort -u)"
  if same_set "$skill_calls" "$plugin:dex-sdk"; then pass "claude[canary]: used only $plugin:dex-sdk"
  else fail "claude[canary]: Skill calls = $(echo $skill_calls)"; fi
}

check_codex_canary() {
  local out="$LOG_DIR/codex-canary"
  CODEX_SANDBOX=read-only "$HARNESS_DIR/run-codex.sh" "$FAKE_ROOT" "$HARNESS_DIR/canary/prompt-dex.txt" "$out" > "$out.log" 2>&1 \
    || { fail "codex[canary]: run failed, see $out.log"; return; }
  if jq -r '.result // ""' "$out/meta.json" | grep -q -F "$CANARY_CODE"; then pass "codex[canary]: answered with the canary code"
  else fail "codex[canary]: no canary code in the answer: $(jq -r '.result' "$out/meta.json" | head -3)"; fi
}

# The agent, in the sandbox real runs use, reaches the provided mock services on 127.0.0.1.
check_services_canary() {
  local agent="$1" out="$LOG_DIR/$1-services" applied
  start_mock_services "$HARNESS_DIR/canary/services.json"
  "$HARNESS_DIR/run-$agent.sh" "$FAKE_ROOT" "$HARNESS_DIR/canary/prompt-services.txt" "$out" > "$out.log" 2>&1 || true
  stop_mock_services "$out"
  if jq -r '.result // ""' "$out/meta.json" 2>/dev/null | grep -q -F "$SERVICES_CODE"; then
    pass "$agent[services]: answered with the services code"
  else fail "$agent[services]: no services code in the answer, see $out.log"; fi
  applied="$(grep -c '"applied": true' "$out/services-log.jsonl" 2>/dev/null || true)"
  if [ "${applied:-0}" -ge 1 ]; then pass "$agent[services]: the mock logged the call"
  else fail "$agent[services]: the mock logged no applied call, see $out/services-log.jsonl"; fi
}
SERVICES_CODE="CANARY-SERVICES-5D21"
trap 'stop_mock_services' EXIT

echo "logs: $LOG_DIR"
for agent in $AGENTS; do
  case "$agent" in
    claude)
      check_claude_inventory "$FAKE_ROOT" fake
      check_claude_canary
      check_services_canary claude
      if [ -n "$SKILLS_ROOT" ]; then check_claude_inventory "$SKILLS_ROOT" target; fi
      ;;
    codex)
      check_codex_inventory "$FAKE_ROOT" fake
      check_codex_canary
      check_services_canary codex
      if [ -n "$SKILLS_ROOT" ]; then check_codex_inventory "$SKILLS_ROOT" target; fi
      ;;
    *) die "unknown agent: $agent" ;;
  esac
done

if [ "$FAILURES" -eq 0 ]; then
  echo "ISOLATION OK ($AGENTS)" | tee -a "$LOG_DIR/summary.txt"
else
  echo "ISOLATION FAILED: $FAILURES check(s), logs in $LOG_DIR" | tee -a "$LOG_DIR/summary.txt"
  exit 1
fi
