# Sourced by objective-checks.sh. Bash 3.2 compatible.
#
# list_environment_copies <dir>: prints, one per line, the directories below <dir>
# that hold installed copies of the agent's project, under any name:
#   - the site-packages of a virtualenv (lib/python*/site-packages and
#     lib64/python*/site-packages next to a pyvenv.cfg), not the rest of the
#     directory, which may hold the agent's own sources;
#   - a pip --target directory (holds a *.dist-info directory) with no project
#     manifest in it or below it;
#   - a cache root (holds a CACHEDIR.TAG with the standard signature) that is not
#     itself a project.
# It never lists <dir> itself, a symlink, or a path with a newline. Nothing is
# deleted: callers only skip these directories. When the scan fails it warns on
# stderr and prints nothing, so nothing is skipped.

ENVIRONMENT_COPY_MANIFESTS="pyproject.toml setup.py setup.cfg requirements.txt go.mod package.json Cargo.toml pom.xml build.gradle build.gradle.kts"

# has_project_manifest <candidate>: succeeds when a project manifest (a file or a
# symlink to one) is in <candidate> or below it, outside *.dist-info directories.
has_project_manifest() {
  local candidate="$1" manifest first=1 found
  local name_args=(-false)
  for manifest in $ENVIRONMENT_COPY_MANIFESTS; do
    if [ $first -eq 1 ]; then name_args=(-name "$manifest"); first=0
    else name_args+=(-o -name "$manifest"); fi
  done
  # Read the whole listing first: an early exit would end find with SIGPIPE.
  found=$(cd "$candidate" 2>/dev/null && find . -mindepth 1 \( -type d -name '*.dist-info' -prune \) \
    -o \( -type f -o -type l \) \( "${name_args[@]}" \) -print 2>/dev/null) || true
  while IFS= read -r manifest; do
    if [ -n "$manifest" ] && [ -f "$candidate/${manifest#./}" ]; then return 0; fi
  done <<EOF_FOUND
$found
EOF_FOUND
  return 1
}

list_environment_copies() {
  local root="${1%/}" path candidate scan status is_venv is_pip manifest layout
  [ -d "$root" ] || return 0
  scan=$(mktemp "${TMPDIR:-/tmp}/envcopies.XXXXXX") || return 0
  status=0
  find "$root" -mindepth 2 \( -type f \( -name pyvenv.cfg -o -name CACHEDIR.TAG \) \
    -o -type d -name '*.dist-info' -prune \) -print0 > "$scan" || status=$?
  if [ $status -ne 0 ]; then
    echo "warning: scanning $root for environment copies failed (find exit $status); skipping none" >&2
    rm -f "$scan"; return 0
  fi
  while IFS= read -r -d '' path; do
    candidate="${path%/*}"
    case "$candidate" in *"
"*) continue ;; esac
    printf '%s\n' "$candidate"
  done < "$scan" | sort -u | while IFS= read -r candidate; do
    [ "$candidate" != "$root" ] || continue
    [ -d "$candidate" ] && [ ! -L "$candidate" ] || continue
    is_venv=0; is_pip=0
    [ -f "$candidate/pyvenv.cfg" ] && is_venv=1
    [ -n "$(find "$candidate" -mindepth 1 -maxdepth 1 -type d -name '*.dist-info' -print 2>/dev/null | head -1)" ] && is_pip=1
    if [ $is_venv -eq 1 ]; then
      for layout in "$candidate"/lib/python*/site-packages "$candidate"/lib64/python*/site-packages; do
        if [ -d "$layout" ] && [ ! -L "$layout" ]; then printf '%s\n' "$layout"; fi
      done
      continue
    elif [ $is_pip -eq 1 ]; then
      has_project_manifest "$candidate" && continue
    else
      # Read the tag only as a regular file, never through a symlink or a FIFO.
      [ -f "$candidate/CACHEDIR.TAG" ] && [ ! -L "$candidate/CACHEDIR.TAG" ] || continue
      head -c 43 "$candidate/CACHEDIR.TAG" 2>/dev/null |
        grep -q '^Signature: 8a477f597d28d172789f06886806bc55' || continue
      # A signed cache is trusted, but not when it is itself a project.
      for manifest in $ENVIRONMENT_COPY_MANIFESTS; do
        [ -e "$candidate/$manifest" ] && continue 2
      done
    fi
    printf '%s\n' "$candidate"
  done
  rm -f "$scan"
  return 0
}

# drop_environment_copies <copies-file>: filters stdin paths, one per line, dropping
# every path inside a directory listed in <copies-file>.
drop_environment_copies() {
  awk 'FILENAME == ARGV[1] { if ($0 != "") copies[++n] = $0 "/"; next }
       { for (i = 1; i <= n; i++) if (index($0, copies[i]) == 1) next; print }' "$1" -
}
