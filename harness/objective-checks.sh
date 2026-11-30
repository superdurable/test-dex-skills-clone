#!/usr/bin/env bash
# Objective checks for one agent workspace: find the project, install dependencies,
# compile or typecheck, and run `dexcli visualize` on the files that define Flows.
#
# Usage: harness/objective-checks.sh <workspace-dir> <lang>
#   lang: ts | typescript | python | go | java | rust | auto (detect from build files)
#
# The workspace is copied to a new /tmp directory first (without node_modules, .venv,
# target, and build outputs), so the agent's output is never modified. Installed copies
# that environment-copies.sh finds are skipped.
# Prints one JSON object on stdout:
#   {"compile": "pass|fail|skipped", "visualize": "pass|fail|skipped", "notes": [...], ...}
# Logs stay in the printed work directory. Bash 3.2 compatible.
# DEX_EXAMPLES_COMMIT and DEX_REPO (a local Dex checkout), both optional:
# Flow files byte-identical to an examples/ file of that Dex commit (examples an agent downloaded)
# are left out of visualize and imports. Without DEX_EXAMPLES_COMMIT nothing is skipped.

set -u

# DEXCLI_DIR (optional): use the same locally built dexcli as the agents.
if [ -n "${DEXCLI_DIR:-}" ]; then PATH="$DEXCLI_DIR:$PATH"; fi

if [ $# -ne 2 ]; then
  echo "usage: $0 <workspace-dir> <lang>" >&2
  exit 2
fi

WORKSPACE_INPUT=$1
LANGUAGE=$2
case "$LANGUAGE" in
  typescript) LANGUAGE=ts ;;
  ts|python|go|java|rust|auto) ;;
  *) echo "unknown language: $LANGUAGE" >&2; exit 2 ;;
esac
if [ ! -d "$WORKSPACE_INPUT" ]; then
  echo "workspace not found: $WORKSPACE_INPUT" >&2
  exit 2
fi
WORKSPACE_SOURCE=$(cd "$WORKSPACE_INPUT" && pwd -P)

STEP_TIMEOUT_SECONDS=${STEP_TIMEOUT_SECONDS:-1800}
WORK=$(mktemp -d /tmp/dexskills-objchk.XXXXXX)
NOTES_FILE="$WORK/notes.txt"
FLOWS_FILE="$WORK/flow-files.txt"
VISUALIZE_RESULTS="$WORK/visualize-results.txt"
: > "$NOTES_FILE"; : > "$FLOWS_FILE"; : > "$VISUALIZE_RESULTS"
COMPILE=skipped
VISUALIZE=skipped
PROJECT=""

note() { printf '%s\n' "$*" >> "$NOTES_FILE"; }

# run_logged <log-name> <command...>: runs with a time limit, output to $WORK/<log-name>.log.
run_logged() {
  log_name=$1; shift
  perl -e 'alarm shift; exec @ARGV or die "exec failed: $!"' "$STEP_TIMEOUT_SECONDS" "$@" \
    > "$WORK/$log_name.log" 2>&1
}

print_summary() {
  python3 - "$COMPILE" "$VISUALIZE" "$NOTES_FILE" "$FLOWS_FILE" "$VISUALIZE_RESULTS" \
    "$WORKSPACE_SOURCE" "$PROJECT" "$LANGUAGE" "$WORK" <<'PY'
import collections, json, sys
compile_status, visualize_status, notes, flows, results, workspace, project, language, work = sys.argv[1:]
def lines(path):
    with open(path) as handle:
        return [line.rstrip("\n") for line in handle if line.strip()]
# Each results line is the path of one per-file visualize record (JSON).
visualize_files = [json.load(open(path)) for path in lines(results)]
codes = collections.Counter(
    f'{d["severity"]}:{d["code"]}' for record in visualize_files for d in record.get("diagnostics", [])
)
print(json.dumps({
    "compile": compile_status,
    "visualize": visualize_status,
    "notes": lines(notes),
    "language": language,
    "workspace": workspace,
    "project": project,
    "flowFiles": lines(flows),
    "visualizeFiles": visualize_files,
    "diagnosticCodes": dict(codes.most_common()),
    "workDir": work,
}, indent=2))
PY
}

# Copy without dependency and build trees.
mkdir -p "$WORK/ws"
rsync -a \
  --exclude node_modules --exclude .venv --exclude venv --exclude target --exclude dist \
  --exclude build --exclude __pycache__ --exclude .gradle --exclude .dex-blob-cache \
  "$WORKSPACE_SOURCE/" "$WORK/ws/"
WS="$WORK/ws"
# Installed copies of the project (virtualenvs, caches, pip --target directories under
# any name) are skipped when looking for projects and sources.
# shellcheck source=environment-copies.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/environment-copies.sh"
ENV_COPIES="$WORK/environment-copies.txt"
list_environment_copies "$WS" > "$ENV_COPIES"

# list_sources <name-pattern...>: source files outside dependency trees, one per line.
list_sources() {
  # No globbing: the name patterns go to find unexpanded.
  set -f
  pattern_args=""
  first=1
  for pattern in "$@"; do
    if [ $first -eq 1 ]; then pattern_args="-name $pattern"; first=0
    else pattern_args="$pattern_args -o -name $pattern"; fi
  done
  # shellcheck disable=SC2086
  find "$WS" \( -name node_modules -o -name .venv -o -name venv -o -name target -o -name dist \
    -o -name build -o -name .git \) -prune -o -type f \( $pattern_args \) -print |
    drop_environment_copies "$ENV_COPIES" | sort
  set +f
}

# find_project <marker-file> [<grep-pattern>]: shallowest directory with the marker,
# preferring one whose marker mentions the pattern.
find_project() {
  marker=$1; wanted=${2:-}
  candidates=$(find "$WS" \( -name node_modules -o -name .venv -o -name target -o -name .git \) -prune \
    -o -type f -name "$marker" -print | drop_environment_copies "$ENV_COPIES" |
    awk '{ print gsub("/", "/") "\t" $0 }' | sort -n | cut -f2-)
  if [ -n "$wanted" ]; then
    for candidate in $candidates; do
      if grep -q "$wanted" "$candidate" 2>/dev/null; then dirname "$candidate"; return 0; fi
    done
  fi
  for candidate in $candidates; do dirname "$candidate"; return 0; done
  return 1
}

# visualize_file <file> <flow-type or ""> [extra dexcli args...]: writes one record with status pass, fail
# (the analyzer reported error diagnostics; warnings alone pass), or error (the tool itself failed), plus every diagnostic.
# Prints the record path.
visualize_file() {
  file=$1; flow=$2; shift 2
  relative=${file#"$WS"/}
  if [ -n "$flow" ]; then set -- "$@" --flow "$flow"; fi
  # One directory per call: sanitized file or Flow names could collide.
  out="$(mktemp -d "$WORK/visualize.XXXXXX")/visualize"
  (cd "$(dirname "$file")" && GOWORK=off perl -e 'alarm shift; exec @ARGV' "$STEP_TIMEOUT_SECONDS" \
    dexcli visualize "$file" --schema-version 2.0 --json --open=false --out "$out" "$@") \
    < /dev/null > "$out.log" 2>&1
  python3 - "$out.json" "$out.log" "$relative" "$flow" > "$out.record.json" <<'PY'
import json, sys
graph_path, log_path, relative, flow = sys.argv[1:]
record = {"file": relative, "status": "error", "errors": 0, "warnings": 0, "diagnostics": []}
if flow:
    record["flow"] = flow
try:
    graph = json.load(open(graph_path))
except Exception:
    # No graph: the tool failed before analysis. Keep its own error message.
    reason = ""
    for line in open(log_path, errors="replace"):
        line = line.strip()
        try:
            reason = json.loads(line).get("error", {}).get("message", "") or reason
        except Exception:
            reason = reason or line
    record["reason"] = reason[:500]
    print(json.dumps(record)); sys.exit()
for d in graph.get("diagnostics") or []:
    span = d.get("span") or {}
    record["diagnostics"].append({
        "severity": d.get("severity", ""),
        "code": d.get("code", ""),
        "message": d.get("message", ""),
        "location": f'{relative}:{span["startLine"]}' if "startLine" in span else relative,
    })
record["errors"] = sum(1 for d in record["diagnostics"] if d["severity"] == "error")
record["warnings"] = len(record["diagnostics"]) - record["errors"]
record["status"] = "pass" if graph.get("valid") and record["errors"] == 0 else "fail"
print(json.dumps(record))
PY
  printf '%s\n' "$out.record.json"
}

# multiple_flow_types <record>: the distinct Flow types that dexcli's multiple_flows selection
# diagnostic names, one per line; nothing when the record has no such diagnostic. The message is
# comma separated, so a name that contains a comma splits; accept_multiple_flows_split detects it.
multiple_flow_types() {
  python3 - "$1" <<'PY'
import json, re, sys
selection = re.compile(r"^source defines multiple Flows; use --flow with one of: (.+)$")
for d in json.load(open(sys.argv[1])).get("diagnostics", []):
    match = selection.match(d.get("message", "")) if d.get("code") == "multiple_flows" else None
    if match:
        names = [name.strip() for name in match.group(1).split(",") if name.strip()]
        print("\n".join(dict.fromkeys(names)))
        break
PY
}

# accept_multiple_flows_split <file-record> <per-flow-record-list>: succeeds only when the
# per-Flow runs analyzed every Flow candidate of the file-level graph (its unknown:flow: nodes,
# matched by source span). Then it removes the multiple_flows diagnostic from the file-level
# record and recomputes its status; otherwise the record keeps that failure.
accept_multiple_flows_split() {
  python3 - "$1" "$2" <<'PY'
import json, sys
record_path, list_path = sys.argv[1:]
def graph(record_file):
    try:
        return json.load(open(record_file[: -len(".record.json")] + ".json"))
    except Exception:
        return {}
def start_line(span):
    return (span or {}).get("startLine")
candidates = [start_line(n.get("span")) for n in graph(record_path).get("nodes") or []
              if str(n.get("id", "")).startswith("unknown:flow:")]
analyzed = set()
for line in open(list_path).read().splitlines():
    per_flow = json.load(open(line))
    flow = graph(line).get("flow") or {}
    if flow.get("name") == per_flow.get("flow"):
        analyzed.add(start_line(flow.get("span")))
if not candidates or None in candidates or not set(candidates) <= analyzed:
    sys.exit(1)
record = json.load(open(record_path))
remaining = [d for d in record["diagnostics"] if d.get("code") != "multiple_flows"]
record["diagnostics"] = remaining
record["errors"] = sum(1 for d in remaining if d["severity"] == "error")
record["warnings"] = len(remaining) - record["errors"]
record["status"] = "fail" if record["errors"] else "pass"
json.dump(record, open(record_path, "w"))
PY
}

# Runs visualize on every Flow file and sets VISUALIZE: fail when any file has error diagnostics,
# else error when the tool failed on any file, else pass.
visualize_flows() {
  if ! command -v dexcli >/dev/null 2>&1; then note "dexcli not on PATH"; VISUALIZE=error; return; fi
  # A solution built on a Dex library (such as dex-agents) may have no local Flow file.
  if [ ! -s "$FLOWS_FILE" ]; then note "no file that defines a Flow was found"; VISUALIZE=skipped; return; fi
  while IFS= read -r relative; do
    record=$(visualize_file "$WS/$relative" "" "$@")
    flow_types=$(multiple_flow_types "$record")
    if [ -z "$flow_types" ]; then printf '%s\n' "$record" >> "$VISUALIZE_RESULTS"; continue; fi
    # A file with several Flows: one record per Flow type. The file-level record stays when it
    # has other error diagnostics, or keeps multiple_flows when not every candidate was analyzed.
    printf '%s\n' "$flow_types" > "$WORK/flow-types.txt"
    : > "$WORK/per-flow-records.txt"
    while IFS= read -r flow_type; do
      visualize_file "$WS/$relative" "$flow_type" "$@" >> "$WORK/per-flow-records.txt"
    done < "$WORK/flow-types.txt"
    if accept_multiple_flows_split "$record" "$WORK/per-flow-records.txt"; then
      note "$relative defines several Flows; visualized each with --flow: $(tr '\n' ';' < "$WORK/flow-types.txt")"
    else
      note "$relative: the --flow runs did not cover every Flow candidate; kept multiple_flows"
    fi
    if python3 -c 'import json,sys; sys.exit(json.load(open(sys.argv[1]))["errors"] == 0)' "$record"; then
      printf '%s\n' "$record" >> "$VISUALIZE_RESULTS"
    fi
    cat "$WORK/per-flow-records.txt" >> "$VISUALIZE_RESULTS"
  done < "$FLOWS_FILE"
  statuses=$(while IFS= read -r record; do
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"])' "$record"
  done < "$VISUALIZE_RESULTS")
  case "$statuses" in
    *fail*) VISUALIZE=fail ;;
    *error*) VISUALIZE=error ;;
    *) VISUALIZE=pass ;;
  esac
  note "dexcli: $(dexcli version 2>&1 | head -1)"
}

# harness_typescript_compiler: a pinned TypeScript that dexcli can load, installed once under
# /tmp, so an agent's own TypeScript version never decides the visualize result.
HARNESS_TYPESCRIPT_VERSION=5.9.3
harness_typescript_compiler() {
  root="/tmp/dexskills-typescript-$HARNESS_TYPESCRIPT_VERSION"
  compiler="$root/node_modules/typescript"
  if [ ! -f "$compiler/package.json" ]; then
    # Install beside it, then rename, so parallel checks never see a half install.
    staging=$(mktemp -d "$root.staging.XXXXXX")
    run_logged harness-typescript npm install --prefix "$staging" --no-audit --no-fund --no-save \
      "typescript@$HARNESS_TYPESCRIPT_VERSION" || { rm -rf "$staging"; return 1; }
    mv "$staging" "$root" 2>/dev/null || rm -rf "$staging"
  fi
  [ -f "$compiler/package.json" ] || return 1
  printf '%s\n' "$compiler"
}

record_flow_files() {
  # $1: grep -E pattern that marks a Flow definition; remaining args: name patterns.
  flow_pattern=$1; shift
  while IFS= read -r file; do
    if ! grep -Eq "$flow_pattern" "$file"; then continue; fi
    if is_verbatim_dex_file "$file"; then
      note "skipped a verbatim copy of a Dex repository file: ${file#"$WS"/}"
      continue
    fi
    printf '%s\n' "${file#"$WS"/}" >> "$FLOWS_FILE"
  done < <(list_sources "$@")
}

# is_verbatim_dex_file <file>: succeeds only when the file's raw bytes equal a blob tracked under
# examples/ at the trusted Dex commit (DEX_EXAMPLES_COMMIT in DEX_REPO), such as an example the
# agent downloaded. Such a file stays in the build; only visualize and Python imports skip it.
DEX_REPO="${DEX_REPO:-}"
DEX_EXAMPLE_BLOBS="$WORK/dex-example-blobs.txt"
if [ -n "${DEX_EXAMPLES_COMMIT:-}" ] && [ -n "$DEX_REPO" ] && \
   git -C "$DEX_REPO" ls-tree -r "$DEX_EXAMPLES_COMMIT" -- examples > "$WORK/dex-example-tree.txt" 2>/dev/null; then
  awk '$2 == "blob" { print $3 }' "$WORK/dex-example-tree.txt" | sort -u > "$DEX_EXAMPLE_BLOBS"
else
  : > "$DEX_EXAMPLE_BLOBS"
  if [ -n "${DEX_EXAMPLES_COMMIT:-}" ]; then
    note "could not list examples of Dex commit $DEX_EXAMPLES_COMMIT in $DEX_REPO; no file is skipped"
  fi
fi
is_verbatim_dex_file() {
  [ -s "$DEX_EXAMPLE_BLOBS" ] || return 1
  # --no-filters hashes the raw bytes, so .gitattributes cannot turn a CRLF edit into a match.
  blob=$(git -C "$DEX_REPO" hash-object --no-filters -- "$1" 2>/dev/null) || return 1
  grep -qx "$blob" "$DEX_EXAMPLE_BLOBS"
}

# drop_vendored_java_sdk_sources: removes from the Flow file list only Java files that are
# byte-identical to the same entry of a local io.superdurable:dex-sdk sources JAR.
drop_vendored_java_sdk_sources() {
  # Only already cached JARs are used; without one, every candidate is analyzed.
  python3 - "$WS" "$FLOWS_FILE" "$NOTES_FILE" <<'PY'
import glob, os, re, sys, zipfile
workspace, flows_path, notes_path = sys.argv[1:]
jars = glob.glob(os.path.expanduser("~/.m2/repository/io/superdurable/dex-sdk/*/*-sources.jar"))
jars += glob.glob(os.path.expanduser(
    "~/.gradle/caches/modules-2/files-2.1/io.superdurable/dex-sdk/*/*/*-sources.jar"))
archives = []
for jar in jars:
    try:
        archives.append(zipfile.ZipFile(jar))
    except Exception:
        pass
package_line = re.compile(rb"^package\s+(io\.superdurable\.dex[\w.]*)\s*;", re.M)
kept, notes = [], []
for relative in open(flows_path).read().splitlines():
    content = open(os.path.join(workspace, relative), "rb").read()
    match = package_line.search(content)
    entry = match and match.group(1).decode().replace(".", "/") + "/" + os.path.basename(relative)
    vendored = False
    for archive in archives if entry else []:
        try:
            vendored = archive.read(entry) == content
        except KeyError:
            continue
        if vendored:
            break
    if vendored:
        notes.append(f"skipped a vendored copy of a Dex SDK source: {relative}")
    else:
        kept.append(relative)
with open(flows_path, "w") as handle:
    handle.write("".join(line + "\n" for line in kept))
with open(notes_path, "a") as handle:
    handle.write("".join(note + "\n" for note in notes))
PY
}

check_ts() {
  PROJECT=$(find_project package.json '@superdurable/dex') || PROJECT=""
  if [ -z "$PROJECT" ]; then note "no package.json found"; COMPILE=fail; return; fi
  cd "$PROJECT" || return
  if [ -f package-lock.json ]; then run_logged npm-install npm ci --no-audit --no-fund
  else run_logged npm-install npm install --no-audit --no-fund; fi || { note "npm install failed; see $WORK/npm-install.log"; COMPILE=fail; return; }
  tsc_cmd="npx --no-install tsc"
  if [ ! -x node_modules/.bin/tsc ]; then
    tsc_cmd="npx --yes -p typescript@5.9.3 tsc"
    note "typescript is not a project dependency; used typescript@5.9.3"
  fi
  if [ -f tsconfig.json ]; then
    # shellcheck disable=SC2086
    run_logged tsc $tsc_cmd -p tsconfig.json --noEmit
  else
    note "no tsconfig.json; typechecked the .ts files with strict NodeNext defaults"
    # shellcheck disable=SC2086
    run_logged tsc $tsc_cmd --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext \
      --skipLibCheck $(list_sources '*.ts' | grep -v '\.d\.ts$')
  fi
  if [ $? -eq 0 ]; then COMPILE=pass; else COMPILE=fail; note "tsc failed; see $WORK/tsc.log"; fi
  record_flow_files 'implements[[:space:]]+Flow[<[:space:]]|getPersistenceSchema[[:space:]]*\(' '*.ts' '*.mts'
  if compiler_dir=$(harness_typescript_compiler); then
    note "visualize used the harness TypeScript $HARNESS_TYPESCRIPT_VERSION"
    visualize_flows --typescript-compiler "$compiler_dir"
  else
    note "could not install the harness TypeScript; see $WORK/harness-typescript.log"
    VISUALIZE=error
  fi
}

check_python() {
  PROJECT=$(find_project pyproject.toml) || PROJECT=$(find_project requirements.txt) || PROJECT=""
  if [ -z "$PROJECT" ]; then
    PROJECT=$(dirname "$(list_sources '*.py' | head -1)" 2>/dev/null)
    note "no pyproject.toml or requirements.txt; installed dex-python-sdk only"
  fi
  if [ -z "$PROJECT" ] || [ "$PROJECT" = "." ]; then note "no Python sources found"; COMPILE=fail; return; fi
  cd "$PROJECT" || return
  run_logged venv uv venv -q .venv --python 3.13 || { note "uv venv failed"; COMPILE=fail; return; }
  python_bin="$PROJECT/.venv/bin/python"
  # The fixed Python 3.13 parses pyproject.toml once, before any interpreter switch; a parse error
  # is a failure. Layout: "tool" (no [project] table), "project" (packaged), or "unpackaged"
  # ([tool.uv] package = false with static dependencies). "dynamic-unpackaged" cannot be resolved.
  project_layout=tool
  requires_python=""
  if [ -f pyproject.toml ]; then
    "$python_bin" -c "
import sys, tomllib
data = tomllib.load(open('pyproject.toml', 'rb'))
project = data.get('project')
work = sys.argv[1]
if project is None:
    layout = 'tool'
elif data.get('tool', {}).get('uv', {}).get('package') is False:
    layout = 'dynamic-unpackaged' if 'dependencies' in project.get('dynamic', []) else 'unpackaged'
    open(work + '/deps.txt', 'w').write(''.join(d + '\n' for d in project.get('dependencies', [])))
else:
    layout = 'project'
open(work + '/pyproject-layout.txt', 'w').write(layout)
open(work + '/requires-python.txt', 'w').write((project or {}).get('requires-python', '').strip())
" "$WORK" 2> "$WORK/pyproject-parse.log" \
      || { note "pyproject.toml could not be parsed; see $WORK/pyproject-parse.log"; COMPILE=fail; return; }
    project_layout=$(cat "$WORK/pyproject-layout.txt")
    requires_python=$(cat "$WORK/requires-python.txt")
  fi
  # uv picks an interpreter that satisfies requires-python; without one the fixed 3.13 stays.
  # uv --python also accepts selectors such as "3.13", so check PEP 440 syntax first.
  if [ -n "$requires_python" ] && ! uv run -q --no-project --python 3.13 --with packaging python -c \
      'import sys; from packaging.specifiers import SpecifierSet; SpecifierSet(sys.argv[1])' \
      "$requires_python" > "$WORK/requires-python-check.log" 2>&1; then
    note "requires-python $requires_python is not a valid PEP 440 specifier; see $WORK/requires-python-check.log"
    COMPILE=fail; return
  fi
  if [ -n "$requires_python" ]; then
    run_logged venv-requires-python uv venv -q --clear .venv --python "$requires_python" \
      || { note "no Python satisfies requires-python $requires_python; see $WORK/venv-requires-python.log"; COMPILE=fail; return; }
    note "venv Python $("$python_bin" -c 'import platform; print(platform.python_version())') for requires-python $requires_python"
  fi
  # The project and requirements.txt resolve together, so neither overrides the other's pins.
  requirements_args=""
  if [ -f requirements.txt ]; then requirements_args="-r requirements.txt"; fi
  if [ "$project_layout" = dynamic-unpackaged ]; then
    note "pyproject.toml sets [tool.uv] package = false with dynamic dependencies; they cannot be resolved"
    COMPILE=fail; return
  elif [ "$project_layout" = unpackaged ]; then
    note "pyproject.toml sets [tool.uv] package = false; installed its dependencies without building it"
    # shellcheck disable=SC2086
    run_logged install uv pip install --python "$python_bin" -r "$WORK/deps.txt" $requirements_args
  elif [ "$project_layout" = project ]; then
    # One resolution; a failure is a compile failure, never retried with less metadata.
    # shellcheck disable=SC2086
    run_logged install uv pip install --python "$python_bin" -e . $requirements_args
  elif [ -f requirements.txt ]; then
    if [ -f pyproject.toml ]; then note "pyproject.toml has no [project] table; installed requirements.txt"; fi
    run_logged install uv pip install --python "$python_bin" -r requirements.txt
  else
    if [ -f pyproject.toml ]; then note "pyproject.toml has no [project] table and no requirements.txt; installed dex-python-sdk only"; fi
    run_logged install uv pip install --python "$python_bin" dex-python-sdk
  fi || { note "dependency install failed; see $WORK/install*.log"; COMPILE=fail; return; }
  record_flow_files '^class[[:space:]]+[A-Za-z0-9_]+\([^)]*Flow\[' '*.py'
  compile_exclude=$("$python_bin" -c 'import os, re, sys
rels = [os.path.relpath(l.rstrip("\n"), sys.argv[2]) for l in open(sys.argv[1]) if l.strip()]
rels = [r for r in rels if r != ".." and not r.startswith("../")]
print("|".join([r"/\.venv/"] + [r"^\./" + re.escape(r) + "/" for r in rels]))' "$ENV_COPIES" "$PROJECT")
  [ -n "$compile_exclude" ] || compile_exclude='/\.venv/'
  run_logged compileall "$python_bin" -m compileall -q . -x "$compile_exclude" || { COMPILE=fail; note "compileall failed; see $WORK/compileall.log"; }
  # Import only the modules that define Flows: scripts may run code at import.
  import_failures=0
  for relative in $(sed "s|^|$WS/|" "$FLOWS_FILE" | sed "s|^$PROJECT/||"); do
    module=$(printf '%s' "$relative" | sed -e 's|^src/||' -e 's|\.py$||' -e 's|/__init__$||' -e 's|/|.|g')
    # The package root is the highest parent that still has __init__.py, so
    # relative imports resolve; the file's own directory serves flat imports.
    file_dir=$(dirname "$PROJECT/$relative")
    pkg_root="$file_dir"
    while [ -f "$pkg_root/__init__.py" ]; do pkg_root=$(dirname "$pkg_root"); done
    pkg_module=$(printf '%s' "${PROJECT}/${relative#./}" | sed -e "s|^$pkg_root/||" -e 's|\.py$||' -e 's|/__init__$||' -e 's|/|.|g')
    # Import as a module so relative imports work; src/ layouts are on the path too.
    if ! (PYTHONPATH="$PROJECT:$PROJECT/src" perl -e 'alarm 120; exec @ARGV' "$python_bin" -c \
        "import importlib,sys; importlib.import_module(sys.argv[1])" "$module") >> "$WORK/imports.log" 2>&1 && \
       ! (cd "$file_dir" && PYTHONPATH="$pkg_root:$file_dir:$PROJECT:$PROJECT/src" perl -e 'alarm 120; exec @ARGV' "$python_bin" -c \
        "import importlib,sys; importlib.import_module(sys.argv[1])" "$pkg_module") >> "$WORK/imports.log" 2>&1; then
      import_failures=$((import_failures + 1))
      note "import failed: $module"
    fi
  done
  if [ "$COMPILE" != fail ]; then
    if [ $import_failures -eq 0 ]; then COMPILE=pass; else COMPILE=fail; fi
  fi
  visualize_flows --python "$python_bin"
}

check_go() {
  PROJECT=$(find_project go.mod 'superdurable/dex/sdk-go') || PROJECT=""
  if [ -z "$PROJECT" ]; then note "no go.mod found"; COMPILE=fail; return; fi
  cd "$PROJECT" || return
  export GOWORK=off GOFLAGS=-mod=mod
  if run_logged go-build go build ./... && run_logged go-vet go vet ./...; then COMPILE=pass
  else COMPILE=fail; note "go build or go vet failed; see $WORK/go-build.log and $WORK/go-vet.log"; fi
  record_flow_files 'GetPersistenceSchema\(\)[[:space:]]+dex\.PersistenceSchema' '*.go'
  visualize_flows
}

check_java() {
  PROJECT=$(find_project pom.xml 'superdurable') || PROJECT=$(find_project build.gradle 'superdurable') \
    || PROJECT=$(find_project build.gradle.kts 'superdurable') || PROJECT=""
  if [ -z "$PROJECT" ]; then note "no pom.xml or Gradle build found"; COMPILE=fail; return; fi
  cd "$PROJECT" || return
  build_ran=1
  if [ -f pom.xml ]; then run_logged build mvn -q -B compile
  elif [ -x gradlew ]; then run_logged build ./gradlew -q compileJava
  elif command -v gradle >/dev/null 2>&1; then run_logged build gradle -q compileJava
  else build_ran=0; note "Gradle build without a wrapper and no gradle on PATH"; fi
  status=$?
  if [ $build_ran -eq 1 ]; then
    if [ $status -eq 0 ]; then COMPILE=pass; else COMPILE=fail; note "build failed; see $WORK/build.log"; fi
  fi
  record_flow_files 'implements[[:space:]]+Flow<' '*.java'
  drop_vendored_java_sdk_sources
  visualize_flows
}

check_rust() {
  PROJECT=$(find_project Cargo.toml 'dex-sdk') || PROJECT=""
  if [ -z "$PROJECT" ]; then note "no Cargo.toml found"; COMPILE=fail; return; fi
  cd "$PROJECT" || return
  if CARGO_TARGET_DIR="$WORK/cargo-target" run_logged cargo-check cargo check --all-targets; then COMPILE=pass
  else COMPILE=fail; note "cargo check failed; see $WORK/cargo-check.log"; fi
  record_flow_files 'impl[[:space:]]+(dex_sdk::)?Flow[[:space:]]+for' '*.rs'
  visualize_flows
}

# any_file_matches <extended-regex>: succeeds when a file named on stdin, one path per
# line, has a matching line. Paths may contain spaces.
any_file_matches() {
  while IFS= read -r file; do
    if [ -n "$file" ] && grep -qsE "$1" "$file"; then return 0; fi
  done
  return 1
}

# detect_language: the language of the Dex project in the workspace, by its build file.
detect_language() {
  if find_project package.json '@superdurable/dex' >/dev/null && \
     find "$WS" -name package.json -not -path '*/node_modules/*' | drop_environment_copies "$ENV_COPIES" |
       any_file_matches '@superdurable/dex'; then
    echo ts; return
  fi
  if find_project go.mod 'superdurable/dex/sdk-go' >/dev/null && \
     find "$WS" -name go.mod | drop_environment_copies "$ENV_COPIES" | any_file_matches 'superdurable/dex/sdk-go'; then
    echo go; return
  fi
  if find "$WS" -name Cargo.toml -not -path '*/target/*' | drop_environment_copies "$ENV_COPIES" |
     any_file_matches 'dex-sdk'; then echo rust; return; fi
  if find "$WS" \( -name pom.xml -o -name 'build.gradle*' \) | drop_environment_copies "$ENV_COPIES" |
     any_file_matches 'superdurable'; then echo java; return; fi
  if find "$WS" \( -name pyproject.toml -o -name 'requirements*.txt' \) -not -path '*/.venv/*' |
       drop_environment_copies "$ENV_COPIES" | any_file_matches 'dex-python-sdk' || \
     list_sources '*.py' | any_file_matches '^(from|import) dex\b'; then echo python; return; fi
  echo unknown
}

if [ "$LANGUAGE" = auto ]; then
  LANGUAGE=$(detect_language)
  note "language detected from the workspace: $LANGUAGE"
fi

case "$LANGUAGE" in
  unknown) note "no Dex project found in the workspace"; COMPILE=fail ;;
  ts) check_ts ;;
  python) check_python ;;
  go) check_go ;;
  java) check_java ;;
  rust) check_rust ;;
esac
cd "$WORK" || true
print_summary
