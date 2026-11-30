#!/usr/bin/env bash
# Regression samples for objective-checks.sh. Builds small Python workspaces under /tmp and
# checks the results. Needs DEX_REPO with the pinned commit below, uv, and network for PyPI.
#
# Usage: harness/test-objective-checks.sh
#
# Samples:
#   verbatim    an examples/ file of the pinned Dex commit, byte for byte: skipped by visualize.
#   crlf        the same file with CRLF line endings, in a Git repository with `*.py text`: analyzed.
#   own         an ordinary Flow file written for the workspace: analyzed.
#   nonexample  a Flow file of the same Dex commit outside examples/, byte for byte: analyzed.
#   helper      a non-Flow module with a syntax error: compileall still fails the check.
#   pins        pyproject.toml and requirements.txt pin different SDK versions: install fails.
#   dynamic     the same conflict with dependencies declared dynamically: install fails.
#   newpython   a project with requires-python >=3.14: the venv matches it and the install passes.
#   prerelease  requires-python >=3.14.0rc1: the venv matches it.
#   lower       requires-python >=3.9,<3.10: the venv matches it (skipped when uv has no 3.9).
#   unsatisfiable  requires-python >=4.0: compile fails with a clear note.
#   toolonly    pyproject.toml without a [project] table: requirements.txt is installed.
#   badtoml     pyproject.toml that does not parse: compile fails with a parse note.
#   envcopies   a renamed virtualenv, a signed cache with a broken file, and a pip --target
#               directory: none of them is compiled or visualized.
#   listing     list_environment_copies lists standalone copies only and deletes nothing.
#   nestedgo    a Go module below a directory with pyvenv.cfg is still the project.
#   samename    a real src/cache/ is compiled although a cache/ directory is skipped.
#   autocache   auto detection ignores build files inside a skipped cache.
#   spaced      auto detection reads Python sources in a path with a space.
#   dotdotcache a cache named ..cache is not compiled.
#   mixedvenv   a virtualenv over a source directory skips only its site-packages; a
#               broken helper in its lib/ still fails compile.

set -u
HARNESS_DIR="$(cd "$(dirname "$0")" && pwd)"
DEX_REPO="${DEX_REPO:?set DEX_REPO to a local Dex checkout}"
PINNED_COMMIT=55284387d0c30492a0b1383ec042e1db754ecc5c
EXAMPLE=examples/python/dex_examples/patterns/parallel/static_parallel_steps_flow.py
NON_EXAMPLE=cli/internal/flowviz/testdata/python/join.py
SDK=dex-python-sdk==1.45.17
OUT=$(mktemp -d /tmp/dexskills-objchk-test.XXXXXX)
FAILURES=0

check() {
  # check <name> <jq expression that must be true> <result json>
  if jq -e "$2" "$3" > /dev/null; then echo "ok    $1"
  else echo "FAIL  $1: $2"; jq -c '{compile, visualize, notes, flowFiles}' "$3"; FAILURES=$((FAILURES + 1)); fi
}

check_satisfies() {
  # check_satisfies <name> <result json>: the venv Python named in the notes satisfies the
  # project's requires-python, judged by packaging's PEP 440 SpecifierSet.
  line=$(jq -r '.notes[] | select(startswith("venv Python "))' "$2" | head -1)
  version=$(printf '%s' "$line" | sed -n 's/^venv Python \([^ ]*\) for requires-python .*/\1/p')
  spec=$(printf '%s' "$line" | sed -n 's/^venv Python [^ ]* for requires-python //p')
  if [ -n "$version" ] && uv run -q --no-project --python 3.13 --with packaging python -c \
      'import sys; from packaging.specifiers import SpecifierSet; sys.exit(0 if SpecifierSet(sys.argv[2]).contains(sys.argv[1], prereleases=True) else 1)' \
      "$version" "$spec" 2> /dev/null; then
    echo "ok    $1 ($version)"
  else
    echo "FAIL  $1: note '$line'"; FAILURES=$((FAILURES + 1))
  fi
}

# Samples verbatim, crlf, own in one workspace.
ws="$OUT/copies"; mkdir -p "$ws/reference"
# A Git repository with `*.py text`, so plain `git hash-object` would hash the CRLF copy as LF.
git init -q "$ws"
echo "$SDK" > "$ws/requirements.txt"
git -C "$DEX_REPO" show "$PINNED_COMMIT:$EXAMPLE" > "$ws/reference/verbatim_flow.py"
perl -pe 's/\n/\r\n/' "$ws/reference/verbatim_flow.py" > "$ws/reference/crlf_flow.py"
printf '*.py text\n' > "$ws/.gitattributes"
{ echo "# Written for this workspace."; cat "$ws/reference/verbatim_flow.py"; } > "$ws/own_flow.py"
git -C "$DEX_REPO" show "$PINNED_COMMIT:$NON_EXAMPLE" > "$ws/reference/nonexample_flow.py"
DEX_REPO="$DEX_REPO" DEX_EXAMPLES_COMMIT="$PINNED_COMMIT" \
  "$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/copies.json" 2> "$OUT/copies.err"
check "verbatim copy is skipped" '.flowFiles | index("reference/verbatim_flow.py") == null' "$OUT/copies.json"
check "skip note names the verbatim copy" \
  '.notes | any(. == "skipped a verbatim copy of a Dex repository file: reference/verbatim_flow.py")' "$OUT/copies.json"
check "only the verbatim copy is skipped" '[.notes[] | select(test("verbatim copy"))] | length == 1' "$OUT/copies.json"
check "crlf edit is analyzed" '.flowFiles | index("reference/crlf_flow.py") != null' "$OUT/copies.json"
check "own file is analyzed" '.flowFiles | index("own_flow.py") != null' "$OUT/copies.json"
check "non-examples Dex file is analyzed" '.flowFiles | index("reference/nonexample_flow.py") != null' "$OUT/copies.json"
check "non-examples Dex file is visualized" \
  '.visualizeFiles | any(.file == "reference/nonexample_flow.py")' "$OUT/copies.json"
DEX_REPO="$DEX_REPO" "$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/copies-nocommit.json" 2> /dev/null
check "nothing is skipped without a commit" '.flowFiles | length == 4' "$OUT/copies-nocommit.json"

# Sample helper: a non-Flow module with a syntax error is still compiled.
ws="$OUT/helper"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
echo "$SDK" > "$ws/requirements.txt"
printf 'def broken(:\n    return 1\n' > "$ws/helpers.py"
DEX_REPO="$DEX_REPO" DEX_EXAMPLES_COMMIT="$PINNED_COMMIT" \
  "$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/helper.json" 2> /dev/null
check "syntax error in a helper fails compile" \
  '.compile == "fail" and (.notes | any(test("compileall failed")))' "$OUT/helper.json"

# Sample pins: one resolution sees both pins and fails.
ws="$OUT/pins"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project]\nname = "pins"\nversion = "0.1.0"\ndependencies = ["dex-python-sdk==1.45.17"]\n' > "$ws/pyproject.toml"
echo "dex-python-sdk==1.45.16" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/pins.json" 2> /dev/null
check "conflicting pins fail the install" '.compile == "fail" and (.notes | any(test("dependency install failed")))' "$OUT/pins.json"

# Sample dynamic: setuptools reads the dependencies from a file; the conflict still fails.
ws="$OUT/dynamic"; mkdir -p "$ws/dynamic_pins"
cp "$OUT/copies/own_flow.py" "$ws/dynamic_pins/"
: > "$ws/dynamic_pins/__init__.py"
printf '[build-system]\nrequires = ["setuptools>=68"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "dynamic-pins"\nversion = "0.1.0"\ndynamic = ["dependencies"]\n\n[tool.setuptools]\npackages = ["dynamic_pins"]\n\n[tool.setuptools.dynamic]\ndependencies = { file = ["deps.in"] }\n' > "$ws/pyproject.toml"
echo "dex-python-sdk==1.45.17" > "$ws/deps.in"
echo "dex-python-sdk==1.45.16" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/dynamic.json" 2> /dev/null
check "conflicting dynamic pins fail the install" '.compile == "fail" and (.notes | any(test("dependency install failed")))' "$OUT/dynamic.json"

# Sample newpython: requires-python excludes the default 3.13 venv.
ws="$OUT/newpython"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project]\nname = "newpython"\nversion = "0.1.0"\nrequires-python = ">=3.14"\ndependencies = ["%s"]\n\n[tool.setuptools]\npy-modules = ["own_flow"]\n' "$SDK" > "$ws/pyproject.toml"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/newpython.json" 2> /dev/null
check "requires-python picks a matching venv" \
  '.compile == "pass" and (.notes | any(test("requires-python >=3.14")))' "$OUT/newpython.json"
check_satisfies "newpython venv satisfies >=3.14" "$OUT/newpython.json"

# Sample prerelease: a prerelease bound is honored, not read as satisfied by 3.13.
ws="$OUT/prerelease"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project]\nname = "prerelease"\nversion = "0.1.0"\nrequires-python = ">=3.14.0rc1"\ndependencies = ["%s"]\n\n[tool.uv]\npackage = false\n' "$SDK" > "$ws/pyproject.toml"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/prerelease.json" 2> /dev/null
check "prerelease constraint installs" '.compile == "pass"' "$OUT/prerelease.json"
check_satisfies "prerelease venv satisfies >=3.14.0rc1" "$OUT/prerelease.json"

# Sample lower: a supported older interpreter is chosen; parsing stays on the fixed 3.13.
if uv python find '>=3.9,<3.10' > /dev/null 2>&1; then
  ws="$OUT/lower"; mkdir -p "$ws"
  printf 'VALUE = 1\n' > "$ws/helper.py"
  printf '[project]\nname = "lower"\nversion = "0.1.0"\nrequires-python = ">=3.9,<3.10"\ndependencies = []\n\n[tool.uv]\npackage = false\n' > "$ws/pyproject.toml"
  "$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/lower.json" 2> /dev/null
  check "lower constraint compiles without a parse failure" \
    '.compile == "pass" and (.notes | all(test("could not be parsed") | not))' "$OUT/lower.json"
  check_satisfies "lower venv satisfies >=3.9,<3.10" "$OUT/lower.json"
else
  echo "skip  lower constraint: uv cannot provide Python >=3.9,<3.10 here"
fi

# Sample invalidspec: a bare version is a uv selector, not a PEP 440 specifier, so it fails.
ws="$OUT/invalidspec"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project]\nname = "invalidspec"\nversion = "0.1.0"\nrequires-python = "3.13"\ndependencies = ["%s"]\n\n[tool.uv]\npackage = false\n' "$SDK" > "$ws/pyproject.toml"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/invalidspec.json" 2> /dev/null
check "invalid requires-python fails" \
  '.compile == "fail" and (.notes | any(test("not a valid PEP 440 specifier")))' "$OUT/invalidspec.json"

# Sample unsatisfiable: no interpreter matches, so the check fails with a clear note.
ws="$OUT/unsatisfiable"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project]\nname = "unsatisfiable"\nversion = "0.1.0"\nrequires-python = ">=4.0"\ndependencies = ["%s"]\n' "$SDK" > "$ws/pyproject.toml"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/unsatisfiable.json" 2> /dev/null
check "unsatisfiable constraint fails" \
  '.compile == "fail" and (.notes | any(test("no Python satisfies requires-python >=4.0")))' "$OUT/unsatisfiable.json"

# Sample toolonly: requirements.txt is installed.
ws="$OUT/toolonly"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' > "$ws/pyproject.toml"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/toolonly.json" 2> /dev/null
check "tool-only pyproject installs requirements" '.compile == "pass" and (.notes | any(test("no \\[project\\] table")))' "$OUT/toolonly.json"

# Sample badtoml: a parse error is a failure, not a tool-only file.
ws="$OUT/badtoml"; mkdir -p "$ws"
cp "$OUT/copies/own_flow.py" "$ws/"
printf '[project\nname = "broken"\n' > "$ws/pyproject.toml"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/badtoml.json" 2> /dev/null
check "unparsable pyproject fails" '.compile == "fail" and (.notes | any(test("could not be parsed")))' "$OUT/badtoml.json"

# Sample envcopies: a renamed virtualenv, a tool cache, and a pip --target
# directory hold installed copies.
ws="$OUT/envcopies"; mkdir -p "$ws/.verify/clean-env/lib/python3.13/site-packages/pkg" "$ws/.uv-cache/archive-v0/x" \
  "$ws/.dex-check/install/pkg" "$ws/.dex-check/install/pkg-0.1.0.dist-info"
cp "$OUT/copies/own_flow.py" "$ws/.dex-check/install/pkg/"
cp "$OUT/copies/own_flow.py" "$ws/"
cp "$OUT/copies/own_flow.py" "$ws/.verify/clean-env/lib/python3.13/site-packages/pkg/"
echo "home = /usr/bin" > "$ws/.verify/clean-env/pyvenv.cfg"
cp "$OUT/copies/own_flow.py" "$ws/.uv-cache/archive-v0/x/"
echo "def broken(:" > "$ws/.uv-cache/archive-v0/x/broken.py"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$ws/.uv-cache/CACHEDIR.TAG"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/envcopies.json" 2> /dev/null
check "virtualenv, cache, and install-target copies are not checked" \
  '.compile == "pass" and .flowFiles == ["own_flow.py"] and (.visualizeFiles | map(.file) == ["own_flow.py"])' \
  "$OUT/envcopies.json"

# Sample listing: list_environment_copies lists only standalone environment copies,
# and nothing in the workspace is deleted.
fn="$OUT/listing"; root="$fn/root"
mkdir -p "$root/.verify/clean-env/lib" "$root/.uv-cache/x" "$root/.dex-check/install/pkg-0.1.0.dist-info" \
  "$root/services/billing/pkg-0.1.0.dist-info" "$root/services/gateway" "$root/fakecache" \
  "$root/stack/api" "$root/vendor/pkg-0.1.0.dist-info" "$root/vendor/tool" \
  "$root/uvsvc/api" "$root/reqsvc/api" "$root/piplib/pkg-0.1.0.dist-info" "$root/piplib/lib" \
  "$root/linkapp" "$root/shared" "$root/[x]env/lib/python3.13/site-packages" "$root/fifopip/pkg-0.1.0.dist-info" \
  "$root/.verify/clean-env/lib/python3.13/site-packages" \
  "$root/$(printf 'odd\nname')" "$fn/outside"
echo "home = /usr/bin" > "$root/.verify/clean-env/pyvenv.cfg"
echo "[project]" > "$root/.verify/clean-env/lib/pyproject.toml"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$root/.uv-cache/CACHEDIR.TAG"
echo "[project]" > "$root/services/billing/pyproject.toml"
echo "module gateway" > "$root/services/gateway/go.mod"
echo "home = /usr/bin" > "$root/services/gateway/pyvenv.cfg"
echo "home = /usr/bin" > "$root/stack/pyvenv.cfg"
echo "module api" > "$root/stack/api/go.mod"
echo "<project/>" > "$root/vendor/tool/pom.xml"
echo "home = /usr/bin" > "$root/uvsvc/pyvenv.cfg"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$root/uvsvc/CACHEDIR.TAG"
echo "module api" > "$root/uvsvc/api/go.mod"
echo "home = /usr/bin" > "$root/reqsvc/pyvenv.cfg"
echo "dex-python-sdk" > "$root/reqsvc/api/requirements.txt"
echo "<project/>" > "$root/piplib/lib/pom.xml"
echo "home = /usr/bin" > "$root/linkapp/pyvenv.cfg"
echo "dex-python-sdk" > "$root/shared/requirements.txt"
ln -s ../shared/requirements.txt "$root/linkapp/requirements.txt"
echo "home = /usr/bin" > "$root/[x]env/pyvenv.cfg"
echo "[project]" > "$root/[x]env/lib/pyproject.toml"
mkfifo "$root/fifopip/CACHEDIR.TAG"
echo "not a cache" > "$root/fakecache/CACHEDIR.TAG"
echo "home = /usr/bin" > "$root/$(printf 'odd\nname')/pyvenv.cfg"
echo "home = /usr/bin" > "$fn/outside/pyvenv.cfg"
echo "home = /usr/bin" > "$root/pyvenv.cfg"
ln -s "$fn/outside" "$root/linked"
( . "$HARNESS_DIR/environment-copies.sh"; list_environment_copies "$root" ) > "$fn/listed.txt" 2> "$fn/stderr.log"
listing_result() {
  # listing_result <name> <directory> <expected: listed|not-listed>
  if grep -qxF "$2" "$fn/listed.txt"; then got=listed; else got=not-listed; fi
  if [ "$got" = "$3" ]; then echo "ok    $1"
  else echo "FAIL  $1: expected $3: $2"; FAILURES=$((FAILURES + 1)); fi
}
listing_result "renamed virtualenv's site-packages is listed" "$root/.verify/clean-env/lib/python3.13/site-packages" listed
listing_result "renamed virtualenv itself is not listed" "$root/.verify/clean-env" not-listed
listing_result "signed cache is listed" "$root/.uv-cache" listed
listing_result "pip --target directory is listed" "$root/.dex-check/install" listed
listing_result "in-place install in a Python project is not listed" "$root/services/billing" not-listed
listing_result "virtualenv made in a Go project is not listed" "$root/services/gateway" not-listed
listing_result "virtualenv with a Go project below it and no layout is not listed" "$root/stack" not-listed
listing_result "pip --target directory with a Maven project below it is not listed" "$root/vendor" not-listed
listing_result "uv virtualenv (pyvenv.cfg and signed tag) with a Go project below it is not listed" "$root/uvsvc" not-listed
listing_result "virtualenv with a requirements.txt project below it is not listed" "$root/reqsvc" not-listed
listing_result "pip --target directory with lib/pom.xml is not listed" "$root/piplib" not-listed
listing_result "virtualenv whose requirements.txt is a symlink is not listed" "$root/linkapp" not-listed
listing_result "site-packages of a virtualenv with brackets in its name is listed" "$root/[x]env/lib/python3.13/site-packages" listed
listing_result "pip --target directory with a FIFO named CACHEDIR.TAG is listed" "$root/fifopip" listed
listing_result "unsigned CACHEDIR.TAG is not listed" "$root/fakecache" not-listed
listing_result "virtualenv with a newline in its name is not listed" "$root/$(printf 'odd\nname')" not-listed
listing_result "symlink is not listed" "$root/linked" not-listed
listing_result "the root is not listed" "$root" not-listed
if [ "$(wc -l < "$fn/listed.txt" | tr -d ' ')" = 5 ]; then echo "ok    exactly five copies are listed"
else echo "FAIL  exactly five copies are listed:"; cat "$fn/listed.txt"; FAILURES=$((FAILURES + 1)); fi
if [ -e "$root/stack/api/go.mod" ] && [ -e "$root/.verify/clean-env/pyvenv.cfg" ]; then echo "ok    nothing is deleted"
else echo "FAIL  nothing is deleted"; FAILURES=$((FAILURES + 1)); fi

# Sample nestedgo: a virtualenv made in a parent of the Go module does not hide it.
ws="$OUT/nestedgo"; mkdir -p "$ws/services/api"
echo "home = /usr/bin" > "$ws/services/pyvenv.cfg"
printf 'module example.com/api\n\ngo 1.22\n\nrequire github.com/superdurable/dex/sdk-go v1.45.17\n' > "$ws/services/api/go.mod"
printf 'package main\n\nfunc main() {}\n' > "$ws/services/api/main.go"
"$HARNESS_DIR/objective-checks.sh" "$ws" go > "$OUT/nestedgo.json" 2> /dev/null
check "a Go module below a virtualenv is still found" '.project | endswith("/services/api")' "$OUT/nestedgo.json"

# Sample samename: a cache named cache/ does not hide the real source directory src/cache/.
ws="$OUT/samename"; mkdir -p "$ws/cache" "$ws/src/cache"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$ws/cache/CACHEDIR.TAG"
cp "$OUT/copies/own_flow.py" "$ws/"
echo "def broken(:" > "$ws/src/cache/broken.py"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/samename.json" 2> /dev/null
check "src/cache/ with the name of a skipped cache is still compiled" '.compile == "fail"' "$OUT/samename.json"

# Sample autocache: a Cargo.toml inside a signed cache does not make a Python project Rust.
ws="$OUT/autocache"; mkdir -p "$ws/.cargo-cache/registry/dex-sdk"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$ws/.cargo-cache/registry/CACHEDIR.TAG"
printf '[package]\nname = "dex-sdk"\n' > "$ws/.cargo-cache/registry/dex-sdk/Cargo.toml"
cp "$OUT/copies/own_flow.py" "$ws/"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" auto > "$OUT/autocache.json" 2> /dev/null
check "auto detection ignores a Cargo.toml in a skipped cache" '.language == "python" and .compile == "pass"' "$OUT/autocache.json"

# Sample spaced: a Python project found only by its imports, in a path with a space.
ws="$OUT/spaced"; mkdir -p "$ws/project with space"
cp "$OUT/copies/own_flow.py" "$ws/project with space/"
"$HARNESS_DIR/objective-checks.sh" "$ws" auto > "$OUT/spaced.json" 2> /dev/null
check "auto detection reads Python sources in a path with a space" '.language == "python"' "$OUT/spaced.json"

# Sample dotdotcache: a signed cache named ..cache is skipped by compileall too.
ws="$OUT/dotdotcache"; mkdir -p "$ws/..cache"
echo "Signature: 8a477f597d28d172789f06886806bc55" > "$ws/..cache/CACHEDIR.TAG"
echo "def broken(:" > "$ws/..cache/broken.py"
cp "$OUT/copies/own_flow.py" "$ws/"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/dotdotcache.json" 2> /dev/null
check "a cache named ..cache is not compiled" '.compile == "pass"' "$OUT/dotdotcache.json"

# Sample mixedvenv: a virtualenv made over an existing source directory skips only its
# generated layout; the Flow next to it is still checked.
ws="$OUT/mixedvenv"; mkdir -p "$ws/services/api" "$ws/services/lib/python3.13/site-packages/pkg" "$ws/services/bin" \
  "$ws/services/lib/shared"
echo "home = /usr/bin" > "$ws/services/pyvenv.cfg"
cp "$OUT/copies/own_flow.py" "$ws/services/api/"
cp "$OUT/copies/own_flow.py" "$ws/services/lib/python3.13/site-packages/pkg/"
echo "def broken(:" > "$ws/services/lib/shared/helper.py"
echo "$SDK" > "$ws/requirements.txt"
"$HARNESS_DIR/objective-checks.sh" "$ws" python > "$OUT/mixedvenv.json" 2> /dev/null
check "sources next to a virtualenv, also in its lib/, are still checked" \
  '.compile == "fail" and .flowFiles == ["services/api/own_flow.py"]' "$OUT/mixedvenv.json"

echo "results in $OUT"
if [ $FAILURES -eq 0 ]; then echo "ALL OK"; else echo "$FAILURES FAILED"; exit 1; fi
