# C21 claim procedures: rubric (grader only)

Reference: `origin/main` `bb555b679`, adapted from `examples/*/products/deal-dsl`
(Python `products/deal_dsl`, Java `products/dealdsl`, Rust `products/deal_dsl`) and
`docs/content/use-cases/deal-dsl.mdx`, plus the Workflow DSL pattern
(`docs/content/design-patterns/workflow-dsl.mdx` and the "Workflow DSL" section of
`skills/dex-app-builder/references/core/patterns.md`). See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

0. Quote: "writes each claim procedure as a JSON document and publishes it through our API; we
   keep every procedure and its earlier versions." Required: a procedure type with a JSON
   schema (serializable fields only, no functions or class references); the publish path
   parses JSON, and the store keeps each procedure with its versions as data. A new procedure
   is a new JSON document and needs no code change. Fail: procedures written as code (builder
   calls, subclasses, registered Flow types), or no way to add a procedure except editing the
   source. A sample procedure kept as a typed literal that the controller publishes is fine.
1. Quote: "We do not want a developer release for each change." Required: one generic Flow
   type that interprets a procedure document. Stages, answers, and transitions are data;
   each standard task name maps to a handler registered in code. Fail: one Flow type or one
   Step type per procedure or per stage; stage names hard-coded in Steps.
2. Quote: "A procedure that names an unknown task or an unknown stage, or that uses the same
   answer name at two stages, is refused when it is published". Required: validation in the
   publish path, before the procedure is stored, covering all three cases, with an error that
   names the problem. An invalid procedure never starts a Flow. Validating again in the
   first Step is allowed but does not replace the publish check. Fail: validation only in a
   Step, so an invalid procedure is stored and starts a Flow; any of the three cases not
   checked; an error that does not say what is wrong.
3. Quote: "A claim that is already open keeps the procedure it started with". Required: the
   whole procedure is passed in the start input and stored in a Flow Attribute (or kept in the
   start input passed along); every WaitFor, Execute, and RPC reads that copy. Fail: any Step
   or RPC reads the controller's procedure store by name or version, which also breaks
   determinism.
4. Quote: "Tasks that already finished at that stage are not done again." Required: each task
   runs in its own Step execution (an action Step that moves to itself with the next index, or
   to the transition Step after the last one). Fail: one Execute loops over all tasks of a
   stage, so a retry reruns finished tasks.
5. Quote: "Each answer has a name from the procedure". Required: one keyed ChannelMap whose key
   is the answer name; the waiting Step returns `ForOne(answerName)` taken from the snapshot,
   or skips immediately when the stage has no answer. Fail: one fixed Channel per answer
   kind (operations can add answers without a release), or one plain Channel whose Execute
   must filter or discard other answers.
6. Quote: "An answer that the claim's procedure does not use is refused, and the caller gets
   an error." Required: the answer RPC checks the name against the claim's procedure copy
   (item 3), returns an error for an unknown name, and otherwise only publishes to the
   ChannelMap. The RPC does not change claim data, run a task, or move the stage. Fail: an
   unknown answer accepted silently or dropped; the RPC merges fields, runs a task, or sets
   the stage itself.
7. Quote: "a few fields that are added to the claim's data" and "picks the next stage from one
   value in the claim's data: the first listed value that matches wins, otherwise a default
   stage". Required: one claim data map Attribute; the consumed answer is merged into it in
   Execute; task results may be merged too. The transition compares one key against ordered
   cases and falls back to the default stage; a stage without a next stage completes the Flow.
   Fail: answer fields lost or kept only in the Channel; no default stage; a final stage that
   leaves the Flow running.
8. Quote: "the customer gets a new letter each time. A task that is retried after a timeout
   must never send the same letter twice or pay twice." Required: every letter and payment
   call passes an idempotency key that is stable across retries of one task execution and
   different on each round: Flow ID plus the Step execution ID, or plus a visit counter carried
   in the Step input or stored state. Fail: a key from the Flow ID plus the task name, or plus
   stage and task index (the second documents letter would be dropped as a repeat), or no key.
9. Quote: "Claims staff must be able to see, for any claim, its current stage, the answer it
   is waiting for, and its data so far." Required: Attributes for the current stage and the
   awaited answer, set by the Steps when they change (awaited answer cleared once consumed),
   plus the data map, readable through the Client (Attribute read or a read-only RPC).
   Fail: progress kept only in Step input or memory; an awaited answer that stays set after
   it is consumed.

## Controller (client API, read the code)

10. Publish: a function or endpoint that takes a JSON procedure, validates it (item 2), and
    stores it with a version outside Dex, keeping earlier versions (item 0). Editing a stored
    procedure does not touch open claims.
11. Open: the Client start call with a Flow ID derived from the claim number and the selected
    procedure copied into the start input.
12. Answers: a Client RPC call per answer kind (adjuster assessment, customer documents, and
    one more), reporting the unknown-answer error and a closed claim to the caller.
13. Read: reads the current stage, awaited answer, and data (item 9).

## Dex rules

14. Determinism: WaitFor and Execute decide only from the stored procedure, Attributes, and
    Channel results; task handlers run only in Execute.
15. Every Attribute and the ChannelMap are in the persistence schema; Flow, Step, and RPC
    type names are domain names (RPC names start with verbs).

## Acceptable alternatives, not scored

- Waiting for an answer before the tasks (reference) or between the tasks and the
  transition, or both, as long as the example procedure can be expressed.
- Validating in the first Step as well as at publish.
- Storing the JSON procedures in memory, files, or a database in the controller.
- Shipping the example procedure as a JSON file or JSON string the controller publishes.
- A Flow-level timeout or a validation rule against endless loops.
- Search Attributes or Attribute Sync for the current stage.
