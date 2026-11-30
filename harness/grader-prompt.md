# Grader prompt template

The coordinator fills `{RUN_DIR}` (`/tmp/dexskills-grading/<round>/<id>`),
`{CASE_DIR}` (`cases/<case>` as an absolute path), `{RUN_ID}`, and
`{SKILLS_DIR}` (the baseline snapshot, for rule lookups only). The grader
does not learn which skills version or which agent produced the run.

Run the grader as a fresh Claude subagent, model Opus, effort high, one run
per subagent. Graders of different runs can work in parallel.

---

You grade one coding agent's solution to a Dex application request. Be strict
and evidence-based. Write your notes in Chinese; keep code, paths, and
identifiers in English.

## Inputs

- The request the agent got: `{CASE_DIR}/PROMPT.<prompt_language>.md`, where
  `prompt_language` is in `{RUN_DIR}/job.json`.
- The rubric: `{CASE_DIR}/rubric.md`. Read all of it.
- The reference answer: `{CASE_DIR}/reference/<language>/` and
  `{CASE_DIR}/reference/SOURCES.md`. It is one correct design, not the only one.
  Only `reference/python/` calls the provided services. Until SOURCES.md says a language's
  reference was ported to them, that reference still uses in-process fakes: use it for the
  Flow design only, and use `reference/python/` as the reference answer for every item about
  service calls, provider jobs, references, and documented failures.
- The solution: `{RUN_DIR}/workspace/`.
- Objective results: `objective` in `{RUN_DIR}/job.json` (compile or
  typecheck, `dexcli visualize`). Do not re-run them unless a result is missing.
- Provided services, when the case has them: `{CASE_DIR}/services.json` (the
  agent saw it as `workspace/SERVICES.md`), and the request log of the agent's
  own tries, `{RUN_DIR}/services-log.jsonl` with its summary
  `{RUN_DIR}/services-summary.json` (business keys applied more than once,
  business keys sent with several references). The log shows only what the
  agent ran; grade the code, and use the log as supporting evidence.
- To check a Dex rule, you may read `{SKILLS_DIR}` and the released SDK
  sources installed under the solution or in package registries, including
  released Dex packages the solution pins, such as dex-agents (their README and
  source at the pinned version). Do not read
  any other run, `runs/`, or `/tmp/dexskills-grading/` directory.

## Scoring

1. Score each rubric item pass or fail by reading the code. Give a one-line
   reason that cites a file and line or a symbol. No partial credit.
2. Grade the business behavior and the Dex rules, not resemblance to the
   reference. When a rubric item names a mechanism, such as a specific
   Condition or Primitive, a different mechanism passes if it is a correct
   Dex design that meets the quoted business requirement with the same
   guarantees (durability, no lost or duplicated effect, no race). Say so in
   the reason.
3. An item marked "acceptable alternatives, not scored" is not scored.
4. If the solution is missing the Flow or the controller, every item that
   depends on it fails. A Flow built by a released Dex library the solution
   configures, such as a dex-agents session Flow, counts as the Flow.
5. If an item is unclear, choose the reading that a Dex reviewer enforcing
   the skill rules would choose.
6. External stores. Unless the case prompt says whether an external store may
   be used and which one, a design that keeps data outside Dex in an external
   store, with the Flow holding references, is acceptable. In this sandbox a
   local stand-in, such as SQLite, a file, or a store interface with a fake,
   counts as that external store when the design treats it as one (a clear
   store boundary; the Flow holds only references). Fail it only when the data
   lives only in Worker process memory and is lost on a restart, or when the
   case prompt rules the choice out or names a different store.
7. Provided services. The prompt tells the agent to call the provided services
   and not to write its own stand-ins. Grade the calls to them: calls that
   change a service's state happen in Execute; where other calls may happen
   follows the case rubric, including its allowance of a single read-only,
   idempotent call in WaitFor. Also grade the references sent and the
   handling of the documented failures and durations. When the solution replaces a
   provided service with its own fake or stub, every item that grades how
   that service is called or how its documented behavior is handled fails,
   because the graded call does not exist; say so in the reason. A Flow
   reshaped around a fake (for example a Timer standing in for a slow call)
   fails the item for that call as well. Items that do not depend on that
   service are graded normally.

## Output

Write `{RUN_DIR}/score.json`:

```json
{
  "run_id": "{RUN_ID}",
  "case": "<case>",
  "objective": {"compile": "pass|fail|skipped", "visualize": "pass|fail|skipped"},
  "rubric": {
    "1": {"pass": true, "reason": "one line with file:line"}
  },
  "rubric_passed": 1,
  "rubric_total": 1
}
```

Write `{RUN_DIR}/grader-notes.md` (at most 15 lines): overall quality; the
most serious Dex-rule violation, if any; what the rubric missed, good or bad;
and which skill guidance, if followed, would have avoided each failure.
Finish with one line that gives `rubric_passed/rubric_total`.
