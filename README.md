# test-dex-skills

Behavior tests for the Dex coding-agent skills. Each case gives an isolated
coding agent a business request only, and compares the Flow and controller
code it writes against a reference answer.

| Path | What |
| --- | --- |
| `harness/` | Isolated runners for Claude Code and Codex, the isolation check, skills snapshots, and the leak audit. See `harness/README.md`. |
| `skills/<label>/` | Frozen snapshots of the skills under test. `SOURCE` says where each came from. |
| `cases/<id>/` | One case: `PROMPT.<lang>.md`, `reference/` (`SOURCES.md` and one project per language), `rubric.md`, `leak-patterns.txt`. See `cases/README.md`. Objective checks for any workspace: `harness/objective-checks.sh <dir> <lang\|auto>`. |
| `results/` | Every graded run from pilot-1 to r17: the agent's code, its score, and the grader's notes. See `results/README.md`. |
| `runs/` | Local run outputs, ignored by Git. |

Set `DEX_REPO` to a local Dex checkout
([superdurable/dex](https://github.com/superdurable/dex)). `snapshot-skills.sh` and
`test-objective-checks.sh` need it, and `objective-checks.sh` uses it to recognize copied
Dex examples. Adjust the local-checkout rule in `harness/leak-patterns-common.txt` to where
the checkout lives.

Run `harness/check-isolation.sh skills/<label>` before every test round.

## License

MIT. See [LICENSE](LICENSE).
