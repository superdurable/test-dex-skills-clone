# C13 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock OCR and color
correction services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Rust references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Interruptible | Static parallel |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/interruptible/interruptible-execution-flow.ts`, `controller.ts`, `work-job-parameters-input.ts` | `examples/typescript/src/patterns/parallel/parallel-step-flows.ts` (static part) |
| Python | `examples/python/dex_examples/patterns/interruptible/interruptible_execution_flow.py`, `controller.py` | `examples/python/dex_examples/patterns/parallel/static_parallel_steps_flow.py` |
| Rust | `examples/rust/src/patterns/interruptible/flow.rs` | `examples/rust/src/patterns/parallel/parallel_step_flows.rs` (static part) |

Pages: `interruptible.mdx`, `parallel/static.mdx`.

## Intended design

`ArchiveDigitizationFlow` (Flow ID `digitize-<collectionId>`):

1. `StartDigitization`: `GoToMany(RecognizeTextBox(box 0), CleanUpImagesBox(box 0))`.
2. `RecognizeTextBox(n)`: WaitFor: box 0 -> skip; else `Timer(1 minute)`. Execute: if
   `stop-requested`, set `ocr-stopped-early`, `GracefulComplete`; else OCR call with reference
   `<flowId>-ocr-<n>`, `ocr-boxes-done = n+1`; last box -> `GracefulComplete`; else
   `GoTo(RecognizeTextBox(n+1))`.
3. `CleanUpImagesBox(n)`: same shape with the color correction service and its own Attributes.
4. RPC `stopDigitization` sets `stop-requested = true`.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Two kinds of work, both start at once, neither waits | One decision with two distinct Step types |
| First box to last, a box takes minutes | One Step execution per box, moving to itself |
| 1-minute pause between boxes | Timer in WaitFor |
| Stop at any time, finish the current box | Stop RPC sets an Attribute; Execute checks before the next box |
| Ends when both finished or stopped | Both branches `GracefulComplete` |
| A restart never redoes a finished box | Box number in committed input; per-box reference |

## Stage B

Written 2026-11-24. Sources re-read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`
(the example files above are unchanged since `e3a1fd393`). Reference code: `reference/ts/`,
`reference/python/`, `reference/rust/`; each has the Flow, OCR and color correction service clients
(Python: HTTP calls to the provided services; TypeScript and Rust: in-process fakes),
and a controller (start, stop RPC, read both kinds' progress with `getAttributes`).

Package versions, read from the registries on 2026-11-24:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Rust | `dex-sdk` | =1.45.8 | crates.io API |
| Rust | `serde` (derive) | 1.0.229 | crates.io |

Checks: `harness/objective-checks.sh <abs path> <lang>` with dexcli 1.48.0, schema 2.0.

| Language | Compile | Visualize |
| --- | --- | --- |
| TypeScript | pass (`npm ci`, `tsc --noEmit`) | pass on `src/archive-digitization-flow.ts`: valid, no diagnostics |
| Python | pass (install, import, `compileall`) | pass on `archive_digitization/archive_digitization_flow.py`: valid, no diagnostics |
| Rust | pass (`cargo check --all-targets`, no warnings) | pass on `src/flow.rs`: valid, no diagnostics |

Design notes:

- Boxes are numbered from 0. Box 0 skips the WaitFor; every later box waits a 1-minute Timer.
  A stop that arrives during the pause takes effect after the pause, before the box starts.
- The box Steps set `executeMethodTimeout` and `heartbeatTimeout` to 30 minutes: a box takes up
  to 20 minutes with a silent service call, and the default heartbeat timeout is one minute.
- Retry budget (added 2026-11-26 for rubric item 11): 3 attempts and a 2-hour total duration,
  with a 1-minute initial and 10-minute maximum interval. The total covers three 30-minute
  attempts plus their backoff. After this change all three objective checks pass again (compile
  and visualize, no diagnostics, dexcli 1.48.0), and the Python Registry builds.
- Service references: `<flowId>-ocr-<n>` and `<flowId>-cleanup-<n>`. The provided
  services (called by the Python reference) ignore a repeated reference and return the original
  result; the TypeScript and Rust fakes only print and return a fixed result (their comments
  said they ignored repeats; corrected after review, 2026-11-24).
- Stop boundary: Execute checks `stop-requested` before the service call, so a stop that commits
  after the next box's Execute was handed to a Worker can let that one box run. The rubric
  accepts this boundary.
- The pause is per digitization run; the prompt does not describe concurrent digitizations.

Registration check after the 2026-11-24 comment change, without a Dex server: TypeScript and
Python constructed their Registry with `ArchiveDigitizationFlow` and imported the controller;
Rust ran `Registry::new().register(...)` in a temporary test against a copy of the crate. All
pass. Objective checks: all three compile pass and visualize pass, no diagnostics.
- The `stopped-early` Attribute is written `true` when a kind ends because of the stop request
  (`false` only for a collection with no boxes); a kind that finishes every box leaves it unset, and the controller reads it as false.
  The interruptible example's `interruptSignal` string becomes the boolean `stop-requested`.
- The Rust Step structs hold their (fake) service as a field (unit struct), so decisions name
  `&RecognizeTextBox::default()`; the analyzer resolves these targets.
- No failure route: a box whose service keeps failing past the retry budget (3 attempts, 2 hours)
  fails the run. The
  prompt does not describe that case, and the rubric does not grade it.
