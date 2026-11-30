# C18 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock vendor
translation service (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Rust references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Long-lived parent | Submission (partitioning, back pressure) | Child, controller |
| --- | --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/parallel-subflows/parallel-subflows.ts` (long-lived part) | same file (submit part) | same file; `controller.ts` |
| Python | `examples/python/dex_examples/patterns/parallel-subflows/advanced_long_live_parent_flow.py` | `submit_request_flow.py` | `example_subflow.py`, `models.py`, `controller.py` |
| Rust | `examples/rust/src/patterns/parallel_subflows/flow.rs` (long-lived part) | same file (submit part) | same file; `controller.rs` |

Pages: `parallel-subflows/long-lived-parent.mdx`, `partitioning.mdx`, `back-pressure.mdx`.

## Intended design

`TranslateDocumentFlow` (child): `TranslateWithVendor` calls the vendor and completes.

`VendorAccountFlow` (Flow IDs `vendor-account-0..3`):

1. `OpenAccountIntake(initial documents)`: publish them to `WaitingDocuments`, `intake-closed = false` (unless already closed),
   `GoToMany(TakeNextDocument x 25)`.
2. `TakeNextDocument`: WaitFor `WaitingDocuments.ForOne()`; Execute -> `GoTo(RunTranslation(doc))`
   (and `in-progress += 1` under a lock).
3. `RunTranslation(doc)`: WaitFor `SubFlow(TranslateDocumentFlow, doc)`; Execute: `in-progress -= 1`;
   `intake-closed` -> `GracefulComplete`; else `GoTo(TakeNextDocument)`.
4. RPCs `offerDocument(doc)` (false at 500 waiting, including the start document, else publish), `closeIntake`, `describeAccount`.

`SubmitDocumentFlow` (Flow ID = submission number): `OfferToAccount` computes
`account = hash(customerId) % 4`; invokes `offerDocument`; refusal -> error (retry with backoff);
not running -> start `VendorAccountFlow` with the document and a reuse policy that allows a new
run; already started -> error (retry). Completes with the account ID on acceptance.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Translation is its own tracked job | Child Flow (SubFlow gate evidence) |
| 25 at once per account | Fixed pool of 25 worker Steps |
| 500 waiting, refuse when full | Serialized RPC size check, including the unpublished start document |
| Same customer, same account | Stable hash partitioning across 4 parents |
| Never lost, retried later across restarts | Submission Flow with durable Step retry |
| Close intake, running finish | Stop flag checked by workers |
| Sending after close opens it again | Start the parent with the document as input |

## Stage B

Written 2026-11-24 against released packages, versions read from the registries. Example
sources re-read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`; the files listed
above are unchanged since `e3a1fd393`.

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Rust | `dex-sdk` | =1.45.8 | `cargo search dex-sdk`, `cargo info dex-sdk` |
| Rust | `serde` | 1.0.229 | as in batch 1 |
| Rust | `uuid` (submission numbers in the controller) | 1.29.3 | `cargo search uuid` |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm ci`, `tsc -p tsconfig.json --noEmit` | pass: 3 Flow files, 3 `start_input_unresolved` warnings, no errors |
| Python | `reference/python/` | pass: `uv pip install -e .`, `compileall`, import of the 3 Flow modules; `Registry([...], allow_async_handlers=True)` built | pass: 3 Flow files, 3 `start_input_unresolved` warnings, no errors |
| Rust | `reference/rust/` | pass: `cargo check --all-targets` | pass: 3 Flow files, 6 `start_input_unresolved` warnings, no errors |

All results come from `harness/objective-checks.sh <reference/<lang>> <lang>`. The warnings say
the shared `TranslationDocument` start input lives in its own file, so it cannot drive a Start
form; they do not affect the graph.

Files: each Flow has its own file (`translate-document-flow`, `vendor-account-flow`,
`submit-document-flow` in each language's naming), plus the document type and account routing,
a vendor service client (Python: HTTP calls to the provided vendor service; TypeScript and
Rust: an in-process fake), and the controller.

Adaptations and decisions beyond the intended design above:

1. Closing the intake (correction to the intended design). In the example, `stop` only sets a
   flag that a worker reads after its child ends. A worker idle in `TakeNextDocument` waits on
   the Channel forever, so the run never ends, and documents still waiting at the close are
   dropped when the last busy worker completes. The reference therefore:
   - `closeIntake` (locks `IntakeClosed`) sets the flag and publishes one `IntakeClosedNotices`
     message per worker (25). `TakeNextDocument` waits
     `AnyOf(WaitingDocuments.ForOne(), IntakeClosedNotices.ForOne())`, documents declared first.
   - `RunTranslation` always moves back to `TakeNextDocument`. With the intake closed,
     `TakeNextDocument` starts no translation: a document it takes goes to
     `ReturnDocumentForResubmission`, which starts a new `SubmitDocumentFlow`
     (`<submission>-returned-<account run ID>`); a notice ends the worker with
     `GracefulComplete`. The run ends when all 25 workers have ended.
   - `offerDocument` refuses while the intake is closed (same lock), so a new document is offered
     again by its submission's retry and reaches the next run once this one has ended.
2. `TranslationsInProgress` is changed by `TakeNextDocument` (+1) and `RunTranslation` (-1) under
   its Attribute lock. Admission and the read-only `describeAccountLoad` count one reserved
   waiting slot until the opening Step publishes the start document and sets `StartDocumentQueued`
   in the same commit. Up to 499 other offers can arrive before that commit.
3. `OfferToAccount` retry: 30 s initial, x2, 15 min cap, unlimited attempts, 365-day total
   duration. After that the submission Flow fails with the document as its input.
4. The translation number is the child Flow ID that Dex generates. A reopened account run
   generates the same child Flow IDs as the run before it (the ID comes from the parent Flow ID,
   Step execution ID, and condition index), and the default SubFlow reuse policy would hand a new
   document an earlier document's completed result. `RunTranslation` therefore starts its child
   with reuse policy `ALWAYS_RESTART`; the previous run's children have all ended, because a run
   ends only after every worker's translation ended. A translation number can then name runs of
   several account runs; its Run ID tells them apart. The vendor idempotency key is the
   submission number (Python: `translate-<submission number>`), so a retry or a document queued
   twice is one translation at a vendor that treats a repeated key as one translation (the
   provided vendor service in Python; the TypeScript and Rust fakes derive the job ID from the
   key), and a restarted child never sends a new document under an old key. Nothing in the
   reference deduplicates on its own side.
5. Client wiring: TypeScript and Python Steps get the Client through a holder bound after the
   Registry is built (the TypeScript skill's rule; the holder also carries `SubmitDocumentFlow`,
   which `VendorAccountFlow` and `SubmitDocumentFlow` need from each other). Rust passes
   `Arc<Client>` into the Worker's Flow instances; the Client's registry holds client-less
   instances, as in the Rust example. All three have the Client in place before the Worker starts.
6. `OpenAccountIntake` takes the `IntakeClosed` lock and preserves a close that arrived
   before the first Step. A document a worker took before
   the close counts as started and is translated.
