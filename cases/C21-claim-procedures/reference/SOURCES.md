# C21 reference sources

Commit read: `origin/main` `bb555b679` (2026-11-25). The deal-dsl example sources last changed
at `899d5a281` (#2296). The draft was first written against `726a8c6c8`. Phase A only: the
reference code (`reference/<lang>/`) is written after the owner reviews the prompt.

## Sources per language

| Language | Flow | Notes |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/products/deal-dsl/deal-dsl-flow.ts` | four interpreter Steps, one action list per state |
| Python | `examples/python/dex_examples/products/deal_dsl/deal_dsl_flow.py` | same shape |
| Rust | `examples/rust/src/products/deal_dsl/flow.rs` | same shape |
| Go (validation and controller ideas only) | `examples/go/products/deal-dsl/model.go`, `controller.go`, `actions.go` | publish-time validation, action registry |

Pages: `docs/content/use-cases/deal-dsl.mdx`; `docs/content/design-patterns/workflow-dsl.mdx`
(#2298). Skill: the "Workflow DSL" section of
`skills/dex-app-builder/references/core/patterns.md`.
Idempotency key rule: `docs/content/concepts/step/index.mdx#idempotency-keys`
(Flow ID plus `StepExecutionID` when a Step runs more than once).

## Intended design

`ClaimProcedureFlow` (Flow ID `claim-<claimNumber>`), start input `{ claimNumber, procedure }`:

1. `OpenClaim`: store the procedure copy, claim data (starting data), and go to
   `AwaitClaimAnswer(firstStage)`.
2. `AwaitClaimAnswer(stage)`: WaitFor skips immediately when the stage has no answer;
   otherwise sets `awaitingAnswer` and returns `ClaimAnswers.ForOne(answerName)`. Execute
   merges the single message into claim data, clears `awaitingAnswer`, sets `currentStage`,
   and goes to `RunClaimTask(stage, 0)` or `ChooseNextStage(stage)`.
3. `RunClaimTask(stage, index)`: runs one registered task with idempotency key
   `<flowId>/<stepExecutionId>`, merges its result, then goes to `RunClaimTask(stage, index+1)`
   or `ChooseNextStage(stage)`.
4. `ChooseNextStage(stage)`: no next stage -> `GracefulComplete(claim data)`; otherwise ordered
   equal cases on one key, else the default stage -> `AwaitClaimAnswer(next)`.
5. RPC `submitClaimAnswer({ name, fields })`: refuses names the stored procedure does not use,
   else publishes to `ClaimAnswers[name]`. RPC or Attribute reads for state.

## Adaptations from deal-dsl

1. Rename deal -> claim; actions -> tasks; conditions -> answers; transition wait not needed.
2. Pass the idempotency key `<flowId>/<stepExecutionId>` to the letter and payment services.
   The examples pass the same key to every action since #2296; see
   `.local/plan/dsl-pattern.md` D4.
3. Move validation to the controller's publish path, not only the first Step.
