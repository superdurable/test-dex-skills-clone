# C6 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
Chosen variant: Await Parallel Steps (Join fork, `endBranch`, `forAllBranches`). The prompt has
no fact that forces separate child lifecycles, so parallel child Flows are an acceptable
alternative, not the reference. No runtime smoke step is planned.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock render service
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The
TypeScript and Rust references still use in-process fakes until they are ported; a fake there
is not the expected shape of a service call.

## TypeScript

- `examples/typescript/src/patterns/parallel/parallel-step-flows.ts` (`AwaitParallelStepsFlow`, `AwaitInit`, `AwaitDoWork`, `Await`)
- `examples/typescript/src/patterns/parallel/controller.ts`

## Python

- `examples/python/dex_examples/patterns/parallel/await_parallel_steps_flow.py`
- `examples/python/dex_examples/patterns/parallel/controller.py`

## Rust

- `examples/rust/src/patterns/parallel/parallel_step_flows.rs` (`AwaitParallelStepsFlow`, `AwaitInit`, `AwaitWork`, `Await`)
- `examples/rust/src/patterns/parallel/controller.rs`

## Adaptations (all languages)

1. Rename: `AwaitParallelStepsFlow` -> `PrintOrderFlow`; `Init` -> `StartRendering`;
   `DoWork` -> `RenderPhoto`; `Await` -> `PackOrder`; Join `parallel-complete` -> `photos-rendered`.
2. Input: an order (order number, photos with ID, size, paper) instead of a count. Each branch
   gets `{photo, round}`.
3. `RenderPhoto` calls the render service (Python: the provided mock service; TypeScript and
   Rust: a fake render function that returns a fixed result for the photo), instead
   of a random sleep, and ends its branch with that result. Add an Execute retry policy with a
   1-hour total duration (the example sets none).
4. `PackOrder` completes with `{photoCount, results}` built from `branchResults`, instead of
   only the count.
5. Controller: start with Flow ID `print-order-<orderNumber>`, describe for status, and wait for
   the output. Drop the other three flows in the file (static, dynamic, first-win) and the
   shared-server routing.

## Stage B

Written 2026-11-23 against released packages (versions checked on the registries that day).

| Language | Package | Files |
| --- | --- | --- |
| ts | `@superdurable/dex` 1.45.16 (npm), `typescript` 5.9.3, `@types/node` 24.19.2 | `ts/src/print-order-flow.ts`, `ts/src/controller.ts`, `ts/src/render-service.ts` |
| python | `dex-python-sdk` 1.45.17 (PyPI), Python 3.13 venv | `python/print_order/print_order_flow.py`, `controller.py`, `render_service.py` |
| rust | `dex-sdk` 1.45.7 (crates.io), `serde` 1.0.229 | `rust/src/flow.rs`, `rust/src/controller.rs`, `rust/src/render_service.rs` |

Checks run and results:

- ts: `npm install`; `npx tsc -p tsconfig.json --noEmit` passes;
  `dexcli visualize src/print-order-flow.ts --schema-version 2.0 --json --open=false` (dexcli
  1.47.20) gives `valid: true` and no diagnostics.
- python: `uv venv .venv --python 3.13`; `uv pip install dex-python-sdk==1.45.17`;
  `.venv/bin/python -c 'import print_order.print_order_flow, print_order.controller'`,
  `.venv/bin/python -m compileall -q print_order`, and constructing `Registry([PrintOrderFlow(...)])`
  pass; `dexcli visualize print_order/print_order_flow.py --python .venv/bin/python
  --schema-version 2.0 --json --open=false` gives `valid: true` and no diagnostics.
- rust: `CARGO_TARGET_DIR=/tmp/dexref-cargo-target-c6 cargo check` passes with no warnings.
  visualize pending dexcli release.

Notes:

- The summary carries `photoCount` and `results` only; the order number is the Flow ID's suffix.
- `RenderPhoto` sets a 1-hour retry (10 s initial, doubling, 5 min cap), as the prompt requires, and a 10-minute method and heartbeat timeout, because a render runs silently for minutes and the default heartbeat timeout is one minute.
- The example code needed no API changes for the released SDKs. Differences from the example:
  the Rust Join result type is `RenderResult` instead of `usize`, and the Rust Flow overrides
  `flow_type`.
