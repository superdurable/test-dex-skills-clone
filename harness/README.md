# Harness

Runs Claude Code and Codex as isolated coding agents that load only the Dex
skills under test, and checks that the isolation holds.

## Before every test round

```bash
harness/check-isolation.sh skills/<label>
```

It must print `ISOLATION OK`. It runs, for each agent:

| Check | Evidence |
| --- | --- |
| Fake-skill inventory: the only skill is the fake `dex-sdk` | Claude: the `system/init` event (`skills`, `plugins`, `memory_paths`, hook events). Codex: the bundled system skills it installed, the absence of a synced `plugins/` directory, and its own skill list. |
| Fake-skill canary: a Dex question is answered with `CANARY-FAKE-DEX-7F3A` | The final answer; for Claude also the `Skill` tool calls. |
| Target inventory (with `skills/<label>`): exactly the skills in that snapshot | Same as the first row. |
| Services canary: the agent, in its real-run sandbox, calls the provided mock services | The code from `canary/services.json` in the final answer, and an applied call in the mock's request log. |

When a Claude Code or Codex upgrade adds a new bundled skill, the check
fails and names it. Add it to `claude-settings.json` (`skillOverrides`) or
`codex-disabled-skills.txt`, then run the check again.

Logs go to a new `/tmp/dexskills-check.*` directory. `AGENTS=claude` or
`AGENTS=codex` checks one agent.

## Snapshot the skills under test

```bash
harness/snapshot-skills.sh <label> <git-ref>        # e.g. baseline-main-<sha> origin/main
harness/snapshot-skills.sh <label> <worktree-dir>   # the improvement branch, uncommitted edits included
```

Agents read the docs Developer reference while they work. To test unmerged
docs changes with a candidate, build the docs in its worktree (`npm run build`
in `docs/`), serve a frozen copy, and snapshot with `DOCS_URL`, which points
every docs.superdurable.io link of the snapshot at the local site:

```bash
harness/serve-docs.sh start <docs-label> <worktree>/docs/build <port>
DOCS_URL=http://127.0.0.1:<port> DOCS_SOURCE_FILE=/tmp/dexskills-docs/<docs-label>/SOURCE \
  harness/snapshot-skills.sh <label> <git-ref>
harness/serve-docs.sh stop <docs-label>    # after the round
```

`run-round.sh` refuses to start when the snapshot's local docs do not answer.
The baseline keeps the live docs, which are built from main.

The baseline is `origin/main`. The candidate is the Dex worktree or branch
where the skills are being improved. `SOURCE` records the ref or worktree,
the commit, and a hash of uncommitted skills changes. Never edit a snapshot;
take a new label instead.

## Run one agent

```bash
harness/run-claude.sh skills/<label> cases/<case>/PROMPT.<lang>.md runs/<round>/<case>/<lang>/claude-1
harness/run-codex.sh  skills/<label> cases/<case>/PROMPT.<lang>.md runs/<round>/<case>/<lang>/codex-1
```

Each case has one prompt per language (`PROMPT.ts.md`, `PROMPT.python.md`,
and so on); C1 also has `PROMPT.unspecified.md`.

Each output directory gets `transcript.jsonl`, `stderr.log`, `meta.json`
(model, timing, exit status, what was loaded, final answer), and
`workspace/` (the agent's files without dependencies or caches).

## Provided mock services

A case with `services.json` gets a running mock of its external services, so
agents call a provided service instead of writing fakes. `run-one.sh` starts
`mock-services/server.py` for each job on a free 127.0.0.1 port, from a copy in
`/tmp/services-mock.*` (no case path in the agent's process list). The agent
gets `DEX_TEST_SERVICES_URL` and a generated `SERVICES.md` in its work
directory. The job stops the server by PID afterwards and keeps
`services-log.jsonl` (every request) and `services-summary.json` (duplicate
applications, unstable references) next to `meta.json`; `blind.py` gives both
to graders. Documented durations run scaled by `MOCK_TIME_SCALE` (default
0.01) and capped at `MOCK_MAX_DELAY_SECONDS` (default 20). To run one agent
by hand with the services, source `lib.sh` and call `start_mock_services
cases/<case>/services.json` before `run-claude.sh` or `run-codex.sh`. Spec
format and log fields: `mock-services/README.md`. Self-test:
`mock-services/test-server.py`.

Isolation, as implemented in `lib.sh`:

- Every run uses a new `mktemp -d` work directory under `/tmp`, outside any
  repository, so no CLAUDE.md or AGENTS.md is discovered.
- `env -i` with a fake HOME and only PATH, locale, Rust and Java paths, and
  the agent's own variables. This drops variables that Orca injects, such as
  `CLAUDE_CODE_PLUGIN_DIRS`.
- Claude: an empty `CLAUDE_CONFIG_DIR`, the token from the keychain service
  `dexskills-eval-claude-token` through `CLAUDE_CODE_OAUTH_TOKEN`, the skills
  staged as a plugin through `--plugin-dir`, `--setting-sources project`,
  and `claude-settings.json` (bundled skills, builtin plugins, auto-memory,
  and plugin hooks off). `ALLOW_PLUGIN_HOOKS=1` keeps the plugin's hooks.
- Codex: a new `CODEX_HOME` with only `auth.json` and a generated
  `config.toml` (plugins, apps, and memories off; every skill in
  `codex-disabled-skills.txt` off), the skills staged in the work directory's
  `.agents/skills/`, and the `workspace-write` sandbox with network access.
- `RUN_TIMEOUT_SECONDS` (default 1800) stops a run. `KEEP_WORK=1` keeps the
  work directory for debugging.
- Defaults: `CLAUDE_MODEL=sonnet`, `CODEX_MODEL=gpt-6.2-sol`, both with
  effort `medium`.

The Claude token is created once with `claude setup-token` and stored with:

```bash
security add-generic-password -a "$USER" -s dexskills-eval-claude-token -w '<token>'
```

## Run a round

```bash
harness/run-round.sh <round> <skills-label> <case-id> [<case-id> ...]
# e.g. AGENTS="claude codex" REPEATS=1 PARALLEL=3 harness/run-round.sh pilot-1 baseline-main-06defb761 C1-expense-approval
```

It runs `check-isolation.sh` first and stops if it fails. Then it runs every
(agent, case, language, repeat) job with `run-one.sh`, `PARALLEL` at a time:
the agent, the leak audit, and `objective-checks.sh`. Full outputs, with
transcripts, stay in `/tmp/dexskills-rounds/<round>/<label>/`; `runs/<round>/<label>/`
keeps `workspace/`, `meta.json`, `audit.json`, `objective.json`, and a
`summary.txt`. It refuses a round and label whose output directory already
exists.

`objective-checks.sh` skips, for visualize and Python imports only, Flow files
whose raw bytes equal an `examples/` file of the snapshot's Dex commit
(`DEX_EXAMPLES_COMMIT`, which `run-one.sh` reads from `SOURCE`). Compilers still
build them. `harness/test-objective-checks.sh` runs its regression samples.

Changed 2026-11-29: the run note appended to every case prompt requires the SDK
and all other runtime dependencies in the project manifest so the application
can be installed in a clean environment.

## Grade blind

```bash
harness/blind.py <round> <label> [<label> ...]
```

It copies every non-void run to `/tmp/dexskills-grading/<round>/<id>/` with
only `workspace/` and `job.json`, and appends the ID map to
`runs/<round>/grading-map.tsv`. Give each ID to a fresh grader with
`grader-prompt.md`; never give a grader the map.

## Run a two-arm round

A two-arm round asks whether the Dex correctness checks help agents beyond the skills. Run
`run-round.sh` twice with the same round, skills label, and cases. Arm B adds
one note to every case prompt; `RUN_LABEL` keeps the arms apart.

```bash
export AGENTS="claude codex" LANGS="go python" REPEATS=3
export DEXCLI_DIR=/abs/dir/with/dexcli-and-dex-server-zd   # one pair built from Dex main, for both arms
RUN_LABEL=<skills-label>-armA harness/run-round.sh two-arm-1 <skills-label> <case-id> ...
RUN_LABEL=<skills-label>-armB ARM_NOTE_FILE=harness/arm-note-dex-checks.md \
  harness/run-round.sh two-arm-1 <skills-label> <case-id> ...
harness/blind.py two-arm-1 <skills-label>-armA <skills-label>-armB
```

Both arms use the same `DEXCLI_DIR`, so the note is the only difference.
`run-round.sh` checks that its `dexcli` and `dex-server-zd` accept the
result-loss flags, and refuses `ARM_NOTE_FILE` without `DEXCLI_DIR`. It also
refuses an output label that already exists. `arm-note-dex-checks.md` asks the
agent to run `dexcli visualize` lock diagnostics and a test against
`dexcli dev -inject-step-result-loss`. It never requires the declared lock
APIs, which no SDK has released yet. `blind.py` drops the `.checks/` directory
that arm B writes and the `dexcli` version note. Grade with `grader-prompt.md`
plus `grader-addendum-cause.md`, then compare:

```bash
harness/compare-labels.py two-arm-1
```

It prints, per label and per agent, the rubric score, failure causes (with the
agent-slip count), defects, tokens, cost, and wall time from `meta.json`, each
with its sample count. Codex reports no USD cost, so a mixed label's cost
covers Claude runs only.

Pending decisions (recommendations, not yet reviewed by the owner):

| # | Decision | Recommendation |
| --- | --- | --- |
| TA-1 | How arm B gets the checks | A fixed prompt note. A skills Verify checklist can be a third arm later. |
| TA-2 | Unreleased tools in arm B | A `dexcli` built from `main` through `DEXCLI_DIR`; no unreleased SDK API. |
| TA-3 | Languages | Go and Python prompts only (27 of 61), the languages the lock diagnostics cover. |
| TA-4 | Size | 27 prompts x 2 agents x 2 arms x 3 repeats = 324 runs, about 11 h at 3 in parallel. |

## Audit a run for answer-key leaks

```bash
harness/audit-leaks.py runs/.../transcript.jsonl harness/leak-patterns-common.txt cases/<case>/leak-patterns.txt
```

It scans tool-call inputs only. A `void` hit, such as reading a local Dex
checkout or the case's reference example, discards the run; rerun it.
A `report` hit, such as reading other Dex examples on GitHub, is counted.
