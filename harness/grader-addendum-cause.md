## Failure classification (two-arm rounds)

Append this section to `grader-prompt.md` when a round compares two arms. You
do not know the arm of the run.

For every rubric item that fails, add two fields to its entry in `score.json`:

```json
"3": {"pass": false, "reason": "...", "cause": "agent-slip", "defect": "lock"}
```

- `cause`, exactly one of:
  - `agent-slip`: the skill states the rule, and the agent did not follow it.
  - `skill-gap`: the skill does not state the rule, or states it wrong.
  - `docs-gap`: the skill links to the Developer reference for the rule, and that page is missing it or wrong.
  - `sdk-or-tool-bug`: a released SDK, `dexcli`, or server behaves differently from its documentation.
- `defect`, exactly one of:
  - `lock`: an Attribute read and then written without the lock that prevents a concurrent update, or a missing single-winner guarantee.
  - `idempotency`: an external effect that can happen twice, or a missing or unstable reference.
  - `completion`: a path that never ends the Flow, or a wait that nothing can satisfy.
  - `other`: anything else.
