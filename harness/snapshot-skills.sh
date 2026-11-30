#!/usr/bin/env bash
# Freezes one version of the Dex skills under skills/<label>/ so every run of
# a round tests the same files, and records where they came from in SOURCE.
#
# Usage:
#   snapshot-skills.sh <label> <git-ref>         # branch, tag, or commit, e.g. origin/main
#   snapshot-skills.sh <label> <worktree-dir>    # a Dex checkout or worktree, uncommitted edits included
#
# DEX_REPO (required: a local Dex checkout) resolves refs.
# The ref form fetches origin first. Refuses to overwrite an existing label.

source "$(dirname "$0")/lib.sh"

[ $# -eq 2 ] || die "usage: snapshot-skills.sh <label> <git-ref | worktree-dir>"
LABEL="$1"; FROM="$2"
DEX_REPO="${DEX_REPO:?set DEX_REPO to a local Dex checkout}"
DEST="$HARNESS_DIR/../skills/$LABEL"
[ ! -e "$DEST" ] || die "skills/$LABEL already exists; pick a new label"
mkdir -p "$DEST"

if [ -d "$FROM" ]; then
  TREE="$(cd "$FROM" && git rev-parse --show-toplevel)"
  require_dir "$TREE/skills"
  rsync -a --exclude '.git' --exclude '__pycache__' --exclude 'node_modules' "$TREE/skills/" "$DEST/"
  COMMIT="$(git -C "$TREE" rev-parse HEAD)"
  BRANCH="$(git -C "$TREE" rev-parse --abbrev-ref HEAD)"
  DIRTY="$(git -C "$TREE" status --porcelain -- skills | wc -l | tr -d ' ')"
  DIFF_SHA="$(git -C "$TREE" diff HEAD -- skills | shasum -a 256 | cut -c1-12)"
  {
    echo "source: worktree $TREE"
    echo "branch: $BRANCH"
    echo "commit: $COMMIT"
    echo "uncommitted skills files: $DIRTY"
    echo "uncommitted skills diff sha256: $DIFF_SHA"
  } > "$DEST/SOURCE"
else
  git -C "$DEX_REPO" fetch -q origin
  COMMIT="$(git -C "$DEX_REPO" rev-parse --verify "$FROM^{commit}")" || die "unknown ref: $FROM"
  git -C "$DEX_REPO" archive "$COMMIT" skills | tar -x -C "$DEST" --strip-components=1
  {
    echo "source: ref $FROM"
    echo "commit: $COMMIT"
    echo "commit date: $(git -C "$DEX_REPO" log -1 --format=%cd --date=iso "$COMMIT")"
  } > "$DEST/SOURCE"
fi

# Examples links point at the snapshot's own Dex commit, as the published
# mirror does (superdurable/dex#2221), so skill text and examples match.
PIN_COMMIT="$(sed -n 's/^commit: //p' "$DEST/SOURCE" | head -1)"
# EXAMPLES_PIN (optional): pin examples links to another Dex commit, such as a
# main commit that already has example fixes the skills branch lacks.
if [ -n "${EXAMPLES_PIN:-}" ]; then
  PIN_COMMIT="$(git -C "$DEX_REPO" rev-parse --verify "$EXAMPLES_PIN^{commit}")" || die "unknown EXAMPLES_PIN: $EXAMPLES_PIN"
fi
if [ "${PIN_EXAMPLES:-1}" = "1" ] && [ -n "$PIN_COMMIT" ]; then
  PINNED="$(grep -rlE 'github\.com/superdurable/dex/(tree|blob)/main/examples/' "$DEST" | wc -l | tr -d ' ')"
  grep -rlE 'github\.com/superdurable/dex/(tree|blob)/main/examples/' "$DEST" | while IFS= read -r file; do
    PIN_COMMIT="$PIN_COMMIT" perl -pi -e 's#(github\.com/superdurable/dex/(?:tree|blob))/main/examples/#$1/$ENV{PIN_COMMIT}/examples/#g' "$file"
  done
  echo "examples links pinned to: $PIN_COMMIT (in $PINNED files)" >> "$DEST/SOURCE"
fi

# DOCS_URL (optional) points every docs.superdurable.io link of the snapshot
# at a local docs build served by serve-docs.sh, so unmerged docs changes are
# tested together with the skills. The Dex branch itself keeps the real URL.
if [ -n "${DOCS_URL:-}" ]; then
  DOCS_URL="${DOCS_URL%/}"
  REWRITTEN="$(grep -rl 'https://docs.superdurable.io' "$DEST" | wc -l | tr -d ' ')"
  grep -rl 'https://docs.superdurable.io' "$DEST" | while IFS= read -r file; do
    DOCS_URL="$DOCS_URL" perl -pi -e 's#https://docs\.superdurable\.io#$ENV{DOCS_URL}#g' "$file"
  done
  {
    echo "docs url: $DOCS_URL (rewritten in $REWRITTEN files)"
    [ -f "${DOCS_SOURCE_FILE:-}" ] && sed 's/^/docs /' "$DOCS_SOURCE_FILE"
  } >> "$DEST/SOURCE"
fi
echo "snapshot: skills/$LABEL"
cat "$DEST/SOURCE"
