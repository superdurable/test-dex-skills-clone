#!/usr/bin/env bash
# Shared helpers for running coding agents in an isolated environment.
# Sourced by run-claude.sh, run-codex.sh, and check-isolation.sh.
# Compatible with the macOS system bash 3.2.

set -euo pipefail

HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REAL_HOME="$HOME"

CLAUDE_MODEL="${CLAUDE_MODEL:-sonnet}"
CLAUDE_EFFORT="${CLAUDE_EFFORT:-medium}"
CODEX_MODEL="${CODEX_MODEL:-gpt-6.2-sol}"
CODEX_EFFORT="${CODEX_EFFORT:-medium}"
KEYCHAIN_SERVICE="${KEYCHAIN_SERVICE:-dexskills-eval-claude-token}"
RUN_TIMEOUT_SECONDS="${RUN_TIMEOUT_SECONDS:-1800}"

# Agent binaries are resolved here and called by absolute path, so the agent's
# own PATH does not need ~/.local/bin (which would let it start nested agents).
CLAUDE_BIN="${CLAUDE_BIN:-$(command -v claude)}"
CODEX_BIN="${CODEX_BIN:-$(command -v codex)}"

# Toolchains the agent may use: Homebrew (go, node, uv, mvn, dexcli), system
# tools, and rustup proxies. Nothing from the user's shell profile.
AGENT_PATH="$REAL_HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# A Node version the Dex TypeScript SDK supports, ahead of Homebrew's default.
if [ -x /opt/homebrew/opt/node@24/bin/node ]; then AGENT_PATH="/opt/homebrew/opt/node@24/bin:$AGENT_PATH"; fi
# DEXCLI_DIR (optional) holds a locally built dexcli that agents and the
# objective checks use instead of the installed one, e.g. an unreleased fix.
if [ -n "${DEXCLI_DIR:-}" ]; then
  [ -x "$DEXCLI_DIR/dexcli" ] || { echo "error: no dexcli in DEXCLI_DIR=$DEXCLI_DIR" >&2; exit 2; }
  AGENT_PATH="$DEXCLI_DIR:$AGENT_PATH"
fi
JAVA_HOME_DIR="$(/usr/libexec/java_home 2>/dev/null || true)"

die() { echo "error: $*" >&2; exit 2; }

# The one fixed test-environment note appended to case prompts (run-one.sh
# sets APPEND_RUN_NOTE=1; canaries do not). It states that nobody answers
# questions and makes dependency declarations a delivery requirement.
RUN_NOTE="No one can answer questions during this task. If a decision is unclear, choose a reasonable option, state the assumption in your handoff, and deliver the complete application. Declare the SDK and all other runtime dependencies in the project manifest so the application can be installed in a clean environment."
# Agents once killed the harness's own processes with pkill -f.
PROCESS_SAFETY_NOTE='Other processes on this machine belong to the test harness, including a `dexcli dev` you did not start and the provided test services. Do not stop them. Record the PID of every process you start, and stop only those PIDs. Never stop processes by name or pattern (`pkill`, `killall`, `pkill -f`, `kill $(pgrep ...)`, `lsof -t ... | xargs kill`). If a port you need is taken, use another port instead of stopping its owner. If you need your own `dexcli dev` or other server, start it on a free port with its own state directory, and stop it by its PID.'

# Prints the prompt text an agent receives.
prompt_text() {
  cat "$1"
  if [ "${APPEND_RUN_NOTE:-0}" = "1" ]; then
    printf '\n\n%s\n\n%s\n' "$RUN_NOTE" "$PROCESS_SAFETY_NOTE"
    # ARM_NOTE_FILE (optional): the treatment note of a two-arm round, case prompts only.
    if [ -n "${ARM_NOTE_FILE:-}" ]; then printf '\n'; cat "$ARM_NOTE_FILE"; fi
  fi
}

require_file() { [ -f "$1" ] || die "missing file: $1"; }
require_dir() { [ -d "$1" ] || die "missing directory: $1"; }

# Prints the Claude OAuth token from the keychain. Never echo it elsewhere.
load_claude_token() {
  local token
  token="$(security find-generic-password -a "$USER" -s "$KEYCHAIN_SERVICE" -w 2>/dev/null || true)"
  [ -n "$token" ] || die "no Claude token in keychain service '$KEYCHAIN_SERVICE' (run 'claude setup-token' and store it, see README)"
  printf '%s' "$token"
}

# Fills ISOLATED_ENV with an `env -i` prefix for the given fake HOME.
isolated_env() {
  local fake_home="$1"
  # No-op `open` and `xdg-open` first on PATH: tools such as `dexcli visualize`
  # must not open the user's browser. Calls are logged for the record.
  local shim_dir="$fake_home/.no-browser"
  # A private temp dir per run: runs must not share state through /tmp.
  mkdir -p "$shim_dir" "$fake_home/tmp"
  local name
  for name in open xdg-open; do
    printf '#!/bin/sh\necho "$0 $*" >> "%s/calls.log"\nexit 0\n' "$shim_dir" > "$shim_dir/$name"
    chmod +x "$shim_dir/$name"
  done
  # A login zsh (`zsh -lc`) runs /etc/zprofile, whose path_helper puts /usr/bin
  # (Python 3.9) first. Restore the agent PATH, as a user's brew shellenv does.
  printf 'export PATH="%s"\n' "$shim_dir:$AGENT_PATH" > "$fake_home/.zprofile"
  ISOLATED_ENV=(env -i
    "PATH=$shim_dir:$AGENT_PATH"
    "HOME=$fake_home"
    "USER=$USER" "LOGNAME=$USER"
    "SHELL=/bin/zsh"
    "LANG=en_US.UTF-8"
    "TERM=xterm-256color"
    "TMPDIR=$fake_home/tmp"
    "RUSTUP_HOME=$REAL_HOME/.rustup"
    "CARGO_HOME=$fake_home/.cargo")
  if [ -n "$JAVA_HOME_DIR" ]; then
    ISOLATED_ENV+=("JAVA_HOME=$JAVA_HOME_DIR")
  fi
  # The provided mock services of the case (start_mock_services), when it has any.
  if [ -n "${DEX_TEST_SERVICES_URL:-}" ]; then
    ISOLATED_ENV+=("DEX_TEST_SERVICES_URL=$DEX_TEST_SERVICES_URL")
  fi
}

# Copies SERVICES_DOC (set by start_mock_services) into the agent's work directory.
stage_services_doc() {
  local run="$1"
  if [ -n "${SERVICES_DOC:-}" ]; then cp "$SERVICES_DOC" "$run/SERVICES.md"; fi
  return 0
}

# Starts harness/mock-services/server.py for a services.json on a free 127.0.0.1 port.
# The server and spec run from a copy outside this repository, so the agent's process list
# shows no case path. Exports DEX_TEST_SERVICES_URL and SERVICES_DOC and sets MOCK_DIR and
# MOCK_PID. MOCK_TIME_SCALE (default 0.01) and MOCK_MAX_DELAY_SECONDS (default 20) shorten
# the documented durations.
start_mock_services() {
  local spec="$1" port="" i
  require_file "$spec"
  MOCK_DIR="$(mktemp -d /tmp/services-mock.XXXXXX)"
  cp "$HARNESS_DIR/mock-services/server.py" "$MOCK_DIR/server.py"
  cp "$spec" "$MOCK_DIR/services.json"
  # exec makes the background PID the server's own, so stop_mock_services kills the server.
  (cd "$MOCK_DIR" && exec env MOCK_TIME_SCALE="${MOCK_TIME_SCALE:-0.01}" \
    MOCK_MAX_DELAY_SECONDS="${MOCK_MAX_DELAY_SECONDS:-20}" \
    python3 server.py serve services.json --log requests.jsonl --port-file port \
    > "$MOCK_DIR/server.log" 2>&1 < /dev/null) &
  MOCK_PID=$!
  for i in $(seq 1 100); do
    if [ -s "$MOCK_DIR/port" ]; then port="$(cat "$MOCK_DIR/port")"; break; fi
    kill -0 "$MOCK_PID" 2>/dev/null || break
    sleep 0.1
  done
  [ -n "$port" ] || { cat "$MOCK_DIR/server.log" >&2; die "mock services did not start for $spec"; }
  export DEX_TEST_SERVICES_URL="http://127.0.0.1:$port"
  python3 "$HARNESS_DIR/mock-services/server.py" describe "$MOCK_DIR/services.json" \
    --base-url "$DEX_TEST_SERVICES_URL" > "$MOCK_DIR/SERVICES.md"
  export SERVICES_DOC="$MOCK_DIR/SERVICES.md"
}

# Stops the server that start_mock_services started (by its PID only) and copies its request
# log and a summary into <out-dir>. Safe to call twice.
stop_mock_services() {
  local out="${1:-}"
  if [ -n "${MOCK_PID:-}" ]; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
    MOCK_PID=""
  fi
  if [ -n "${MOCK_DIR:-}" ] && [ -d "$MOCK_DIR" ]; then
    if [ -n "$out" ]; then
      cp "$MOCK_DIR/requests.jsonl" "$out/services-log.jsonl" 2>/dev/null || true
      python3 "$HARNESS_DIR/mock-services/summarize-log.py" "$out/services-log.jsonl" --json \
        > "$out/services-summary.json" 2>/dev/null || true
    fi
    rm -rf "$MOCK_DIR"
    MOCK_DIR=""
  fi
  unset DEX_TEST_SERVICES_URL SERVICES_DOC
  return 0
}

# Lists the skill names in a skills root: every direct child directory with a
# SKILL.md, using the `name:` field of its front matter.
list_skill_names() {
  local root="$1" dir name
  for dir in "$root"/*/; do
    [ -f "$dir/SKILL.md" ] || continue
    name="$(awk '/^---$/{n++; next} n==1 && /^name:/{sub(/^name:[ \t]*/, ""); print; exit}' "$dir/SKILL.md")"
    [ -n "$name" ] || name="$(basename "$dir")"
    echo "$name"
  done | sort
}

# Prints the plugin name from <skills-root>/.claude-plugin/plugin.json.
claude_plugin_name() {
  jq -r '.name' "$1/.claude-plugin/plugin.json"
}

# Copies a skills root into a standard Claude plugin layout:
# <dest>/.claude-plugin/plugin.json, <dest>/hooks, <dest>/skills/<skill>/.
# The Dex skills declare their skill directories in marketplace.json, which
# --plugin-dir does not read, so the skills go under skills/ explicitly.
stage_claude_plugin() {
  local src="$1" dest="$2" dir
  require_file "$src/.claude-plugin/plugin.json"
  mkdir -p "$dest/.claude-plugin" "$dest/skills"
  cp "$src/.claude-plugin/plugin.json" "$dest/.claude-plugin/plugin.json"
  if [ -d "$src/hooks" ]; then cp -R "$src/hooks" "$dest/hooks"; fi
  for dir in "$src"/*/; do
    [ -f "$dir/SKILL.md" ] && cp -R "${dir%/}" "$dest/skills/"
  done
  return 0
}

# Copies every skill of a skills root into <run>/.agents/skills/ for Codex.
stage_codex_skills() {
  local src="$1" run="$2" dir
  mkdir -p "$run/.agents/skills"
  for dir in "$src"/*/; do
    [ -f "$dir/SKILL.md" ] && cp -R "${dir%/}" "$run/.agents/skills/"
  done
  return 0
}

# Writes the Claude settings file: the checked-in isolation settings, plus
# disableAllHooks unless ALLOW_PLUGIN_HOOKS=1.
write_claude_settings() {
  local dest="$1"
  if [ "${ALLOW_PLUGIN_HOOKS:-0}" = "1" ]; then
    cp "$HARNESS_DIR/claude-settings.json" "$dest"
  else
    jq '. + {disableAllHooks: true}' "$HARNESS_DIR/claude-settings.json" > "$dest"
  fi
}

# Writes an isolated Codex config.toml: model, effort, features off, and every
# bundled system skill in codex-disabled-skills.txt turned off.
write_codex_config() {
  local codex_home="$1" name
  {
    printf 'model = "%s"\n' "$CODEX_MODEL"
    printf 'model_reasoning_effort = "%s"\n\n' "$CODEX_EFFORT"
    printf '[features]\nplugins = false\nremote_plugin = false\napps = false\nplugin_sharing = false\nmemories = false\n'
    while IFS= read -r name; do
      case "$name" in ''|'#'*) continue ;; esac
      printf '\n[[skills.config]]\nname = "%s"\nenabled = false\n' "$name"
    done < "$HARNESS_DIR/codex-disabled-skills.txt"
  } > "$codex_home/config.toml"
}

# Runs a command and sends it SIGTERM after the given number of seconds.
# Returns the command's exit status (143 after a timeout).
run_with_timeout() {
  local seconds="$1"; shift
  "$@" &
  local pid=$!
  ( sleep "$seconds"; kill -TERM "$pid" 2>/dev/null ) &
  local watchdog=$!
  local status=0
  wait "$pid" || status=$?
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  return "$status"
}

# Deletes a run's work directory unless KEEP_WORK=1. The Go module cache is
# read-only, so write permission is restored first. Never fails the run.
remove_work_dir() {
  local work="$1"
  if [ "${KEEP_WORK:-0}" = "1" ]; then echo "work dir kept: $work"; return 0; fi
  chmod -R u+w "$work" 2>/dev/null || true
  rm -rf "$work" 2>/dev/null || echo "warning: could not fully remove $work" >&2
  return 0
}

# Copies the agent's work into <out>/workspace, without dependencies, caches,
# the fake HOME, or the staged skills.
collect_workspace() {
  local run="$1" out="$2"
  mkdir -p "$out/workspace"
  rsync -a \
    --exclude '.git' --exclude '.home' --exclude '.agents' --exclude '.claude' --exclude '.codex' \
    --exclude 'node_modules' --exclude 'target' --exclude '.venv' --exclude '__pycache__' \
    --exclude '.gradle' --exclude '.m2' --exclude 'dist' --exclude 'build' \
    "$run/" "$out/workspace/"
}
