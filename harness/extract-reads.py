#!/usr/bin/env python3
"""Lists what one agent run read: skills, skill files, docs pages, and examples.

Usage: extract-reads.py <transcript.jsonl>

Scans tool-call inputs only (Claude tool_use blocks, Codex command
executions), the same scope as audit-leaks.py, and prints JSON:
  skills_invoked   Skill tool calls (Claude)
  skill_files      files under a staged skill, as <skill>/<path>
  docs_pages       docs.superdurable.io or local docs paths fetched
  examples         GitHub examples paths fetched
  read_patterns_md whether references/core/patterns.md of any staged skill was read
                   (it moved from dex-sdk to dex-app-builder)
"""

import json
import re
import sys

SKILLS = ("dex-sdk", "dex-app-builder", "dex-connector-contributor")
SKILL_FILE = re.compile(r"(?:^|[/\s\"'])(" + "|".join(SKILLS) + r")/([A-Za-z0-9_./-]+\.(?:md|py|mjs|json|txt))")
DOCS_URL = re.compile(r"https?://(?:docs\.superdurable\.io|127\.0\.0\.1:\d+|localhost:\d+)(/[^\s\"'|)>\\]*)")
EXAMPLE_URL = re.compile(
    r"(?:github\.com/superdurable/dex/(?:tree|blob)/[^/\s]+|raw\.githubusercontent\.com/superdurable/dex/[^/\s]+"
    r"|api\.github\.com/repos/superdurable/dex/contents)/(examples/[^\s\"'|)>\\?]*)"
)


def tool_inputs(transcript_path):
    """Yields (kind, text) for every tool-call input in the transcript."""
    with open(transcript_path, encoding="utf-8", errors="replace") as handle:
        for line in handle:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "assistant":
                for block in event.get("message", {}).get("content", []) or []:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        yield block.get("name", ""), block.get("input", {})
            elif event.get("type") == "item.completed":
                item = event.get("item", {})
                if item.get("type") == "command_execution":
                    yield "command", {"command": item.get("command", "")}


CD_DIR = re.compile(r"(?:^|[;&|(]\s*|\s)cd\s+(\S+)")
RELATIVE_FILE = re.compile(r"(?<![\w./-])((?:\.\./)*[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*\.md)\b")


def resolve_relative(command):
    """Returns skill-relative paths that a shell command names relative to a `cd` into a skill."""
    found = set()
    cd_dirs = CD_DIR.findall(command)
    if not cd_dirs:
        return found
    base = cd_dirs[-1].rstrip(";&|)").strip("'\"").rstrip("/")
    match = re.search(r"(" + "|".join(SKILLS) + r")((?:/[A-Za-z0-9_.-]+)*)$", base)
    if not match:
        return found
    skill, sub = match.group(1), match.group(2).strip("/")
    for rel in RELATIVE_FILE.findall(command):
        parts = [p for p in (sub.split("/") if sub else [])]
        for piece in rel.split("/"):
            if piece == "..":
                if parts:
                    parts.pop()
            else:
                parts.append(piece)
        found.add(f"{skill}/{'/'.join(parts)}")
    return found


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    skills_invoked, skill_files, docs_pages, examples = set(), set(), set(), set()
    for kind, tool_input in tool_inputs(sys.argv[1]):
        if kind == "Skill":
            skills_invoked.add(str(tool_input.get("skill", "")))
            continue
        text = json.dumps(tool_input)
        for skill, path in SKILL_FILE.findall(text):
            skill_files.add(f"{skill}/{path}")
        command = tool_input.get("command") if isinstance(tool_input, dict) else None
        if isinstance(command, str):
            skill_files.update(resolve_relative(command))
        for path in DOCS_URL.findall(text):
            docs_pages.add(path.split("#")[0])
        for path in EXAMPLE_URL.findall(text):
            examples.add(path.rstrip("/"))
    print(json.dumps({
        "skills_invoked": sorted(skills_invoked),
        "skill_files": sorted(skill_files),
        "docs_pages": sorted(docs_pages),
        "examples": sorted(examples),
        "read_patterns_md": any(f"{skill}/references/core/patterns.md" in skill_files for skill in SKILLS),
    }, indent=2))


if __name__ == "__main__":
    main()
