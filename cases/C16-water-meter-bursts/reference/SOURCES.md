# C16 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock consumption
record and leak check services (`services.json`, served by `harness/mock-services/`) over HTTP
at `DEX_TEST_SERVICES_URL` (`meter_services.py`). The TypeScript and Go references
(`meter-services.ts`, `meter_services.go`) still use in-process fakes until they are ported; a
fake there is not the expected shape of a service call.

## Sources per language

| Language | Flow | Controller |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/drain-channels/external-publishing/draining-channel-flow.ts` | `controller.ts` in the same folder |
| Python | `examples/python/dex_examples/patterns/drain-channels/external_publishing/draining_channel_flow.py` | `controller.py` in the same folder |
| Go | `examples/go/patterns/drain-channels/external-publishing/workflow.go` | `controller.go` in the same folder |

Page: `draining-channel-for-external-publishing.mdx` (index `drain-channels.mdx`). Start identity:
`skills/dex-sdk/references/core/patterns.md#root-flow-admission`.

## Intended design

`MeterReadingFlow` (Flow ID `meter-<meterId>`):

1. `ApplyMeterReading`: WaitFor: if the input holds the start reading, skip; else
   `MeterReadings.ForOne()`. Execute: consumption call (reference `<meterId>-<sequence>`), leak
   check, `readings-done += 1`, then `ForceCompleteIfChannelsEmpty([MeterReadings], fallback =
   GoTo(ApplyMeterReading(no start reading)))`.
2. RPC `submitMeterReading(reading)`: validate, publish.

Controller `acceptReading(reading)`: invoke the RPC on `meter-<meterId>`; on not running, start
with the reading as input and a reuse policy that allows a new run after completion; on
already-started, invoke the RPC again.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Order per meter, meters independent | Flow per meter, one consumer |
| Nothing open for a quiet meter | `ForceCompleteIfChannelsEmpty` with fallback |
| Every reading accepted, also at the end of a burst | RPC first, start on not running, retry RPC on start race |
| Gateway resends | Reference meter ID + sequence |
| Done count during a burst | Attribute written by the consumer |

## Stage B

Written 2026-11-24. Example sources read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`
(the three example folders are unchanged since `e3a1fd393`). Released packages, versions read
from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go list -m -versions` |

Files: `ts/src/meter-reading-flow.ts`, `ts/src/controller.ts`, `ts/src/meter-services.ts`;
`python/meter_readings/meter_reading_flow.py`, `controller.py`, `meter_services.py`;
`go/workflow.go`, `go/controller.go`, `go/meter_services.go`.

`harness/objective-checks.sh` with dexcli v1.48.0 (schema 2.0):

| Language | Compile | Visualize |
| --- | --- | --- |
| TypeScript | pass | pass, no diagnostics |
| Python | pass | pass, no diagnostics |
| Go | pass (`go build`, `go vet`) | pass, no diagnostics |

Notes:

- ID reuse policy: the default policy rejects every reused Flow ID, the same as `DISALLOW`
  (TypeScript `IdReusePolicy.DEFAULT` doc, Go `IDReuseDefault` doc, and server-zd
  `flow_start.rs`: `Unspecified | DisallowReuse => latest.is_some()`). The controller passes
  `ALLOW_IF_NOT_RUNNING`. Rubric item 4 said the default allows a new run after completion;
  that was corrected in phase B.
- The start also passes a Request ID derived from the reading (`meter-reading-<meterId>-<sequence>`)
  with ignore-already-started. A resend of the reading that started the latest run, even after
  that run completed, returns that run as success (server-zd `flow_start.rs`: a matching request
  ID replies before ID reuse). Without ignore-already-started that resend got AlreadyStarted on
  every round and was reported as not accepted (fixed after review, 2026-11-24). A start that
  loses to a different reading still gets AlreadyStarted, and the controller publishes again.
  The accept loop is bounded to 3 publish-or-start rounds.
- The start input is a concrete `PendingMeterReading { startReading? }` instead of an optional
  reading, so the start form has a type. `MeterReading` lives in the Flow file; the analyzer
  warns `start_input_unresolved` when the start input's field type is in another file.
- The RPC validates (non-empty meter ID, non-negative volume) and publishes; it writes no
  Attribute. `readings-done` is written only by `ApplyMeterReading` and counts the current run.
- Go: `GetDexDisplay` shows `readings-done`; `GetDexSummary` is empty.

Registration check after the 2026-11-24 controller fix, without a Dex server: Go ran
`dex.NewRegistry` on `NewMeterReadingFlow(...)` in a temporary test; TypeScript compiled with
`tsc` to a temporary directory and constructed `new Registry([new MeterReadingFlow(...)])` under
Node; Python constructed `Registry([MeterReadingFlow(...)])` and imported the controller. All
pass. Objective checks after the fix: all three compile pass and visualize pass, no diagnostics.
