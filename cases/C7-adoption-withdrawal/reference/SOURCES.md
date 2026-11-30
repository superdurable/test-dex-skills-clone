# C7 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).
Phase B builds `reference/<lang>/` from these files. Objective checks: compile or typecheck
plus `dexcli visualize`.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock visit service
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The
TypeScript and Java references still use in-process fakes until they are ported; a fake there
is not the expected shape of a service call. Changed 2026-11-27: the visit service is a job
with a lifecycle (book, status lookups until pass or fail, cancel); the TypeScript and Java
fakes still answer the result in one call and need the same port.

## Sources per language

| Language | Flow files | Client usage |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/cancel-case/loan-application-flow.ts`, `credit-check-flow.ts` | `examples/typescript/test/integ/control-structure-patterns.test.ts` |
| Python | `examples/python/dex_examples/patterns/cancel-case/loan_application_flow.py`, `credit_check_flow.py` | `examples/python/tests/integ/test_control_structure_patterns.py` |
| Java | `examples/java/src/main/java/io/superdurable/dex/patterns/cancelcase/LoanApplicationFlow.java`, `CreditCheckFlow.java` | `examples/java/src/test/java/io/superdurable/dex/integ/ControlStructurePatternsIntegTest.java` |

Pattern page: `docs/content/design-patterns/cancel-case.mdx`. Skill:
`skills/dex-sdk/references/core/patterns.md#cancel-with-child-flows`.

## Intended design

`AdoptionApplicationFlow` (Flow ID `adoption-<applicationNumber>`):

1. `RunHomeVisit`: WaitFor `AnyOf(ApplicationWithdrawn.ForOne(), SubFlow(HomeVisitFlow, visitRequest, Flow timeout 21 days))`.
   Execute: on withdrawal, `client.stopFlow(subFlowID)` (not found, not active, closing =
   stopped), then cancel the visit at the visit service with that visit number (Python:
   `POST /visits/home-visits/{visit_number}/cancellation`; a done visit is unchanged, and a
   cancel that beats a booking still on its way cancels that booking on arrival), set `stopped-visit-id` and `application-status = withdrawn`, `ForceFail("withdrawn")`.
   On a visit result: pass -> `AwaitCounselorDecision`; fail -> `CloseDeclined`.
2. `AwaitCounselorDecision`: WaitFor `AnyOf(ApplicationWithdrawn.ForOne(), CounselorDecided.ForOne())`.
   Execute: withdrawal -> status withdrawn, `ForceFail`; decision -> status approved or declined,
   `GracefulComplete`.
3. RPCs: `withdrawApplication(reason)` publishes to `ApplicationWithdrawn`;
   `decideApplication(approve, note)` publishes to `CounselorDecided`.

`HomeVisitFlow` (Python, the provided mock service): `BookHomeVisit` books the visit in Execute
with the Flow ID as the visit number (the service's reference), then `CheckHomeVisitStatus`
waits a durable Timer (`VISIT_STATUS_CHECK_INTERVAL`, 6 hours) and looks up the status once in
Execute, looping until pass or fail, which it completes with; any other status (cancelled by
the visit team) force-fails the visit Flow. TypeScript and Java: one Step `RequestHomeVisit`
asks a fake for the result and completes with pass or fail.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Visit is its own tracked job with its own number, started by partner shelters directly | Separate Flow type. The prompt states it is an existing separate job, so a separate Flow is required. The reference starts it as a SubFlow; a top-level Flow started through the Client with a stable visit ID and its result sent back durably is an equally correct design. |
| Withdraw at any time until the decision | Cancel RPC publishing to a Channel; cancel Condition in every wait |
| Visit must be stopped so no visitor is sent | `StopFlow` on the SubFlow ID, then the visit service cancel with that visit number, before closing |
| Visit takes up to 3 weeks; the service answers scheduled until done | Book once by visit number, then a Timer between status lookups until pass or fail |
| Withdrawal wins at the same moment | Cancel Channel declared before the decision Channel; against the SubFlow it wins by canonical order (Channels before SubFlows) |
| Visit ends on its own after 21 days | Flow timeout on the SubFlow |
| Staff see which visit was stopped | `stopped-visit-id` Attribute |

## Adaptations

Rename `LoanApplicationFlow` -> `AdoptionApplicationFlow`, `CreditCheckFlow` -> `HomeVisitFlow`,
`cancelApplication` -> `withdrawApplication`, `decideApplication` keeps its shape,
`stoppedCreditCheckFlowId` -> `stoppedVisitFlowId`; 7-day child timeout -> 21 days; add the
failed-visit branch.

## Stage B

Written 2026-11-24 against released packages, versions read from the registries that day
(`origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834` for the example sources):

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central `maven-metadata.xml` (latest and release) |

Every API used was checked in the installed artifact: TS `dist/src/subflow.d.ts` (`SubFlowOptions.timeoutMs`,
`reusePolicy`, `SubFlow.getFlowId`), `client.d.ts` (`stopFlow`, `getAttributes`, `invokeRPC`); Python
`dex.SubFlowOptions(timeout=..., reuse_policy=...)`, `AsyncClient`, `Registry(..., allow_async_handlers=True)`;
Java `javap` on `SubFlow`, `SubFlowOptions$Builder.timeout`, `StopFlowOptions(StopType, String)`,
`Client.newRpcStub`, `Client.getAttributes`, and the three Flow-state exceptions.

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0, schema 2.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npx tsc -p tsconfig.json --noEmit` | pass on `src/adoption-application-flow.ts` and `src/home-visit-flow.ts`: valid, no diagnostics |
| Python | `reference/python/` | pass: import, `python -m compileall` | pass on `adoption_applications/adoption_application_flow.py` and `home_visit_flow.py`: valid, no diagnostics |
| Java | `reference/java/` | pass: `mvn -q compile` | pass on `AdoptionApplicationFlow.java` and `HomeVisitFlow.java`: valid, no diagnostics |

Every reference passed `harness/objective-checks.sh <dir> <lang>` (compile pass, visualize pass,
no diagnostic codes). An offline smoke run also built each Registry and Client (and the Java RPC
stub) without a server.

Design notes:

- An `OpenApplication` start Step sets `applicationStatus = visiting` before `RunHomeVisit` waits.
  Start options can also set initial Attributes; either is correct. Until the first Step
  commits, the status reads as unset. A withdrawal sent before the wait starts stays in the
  Channel and wins the first wait.
- The minimal controller builds the Registry and Client only, like the other cases in this
  suite; the Worker serves the same Registry.
- The visit number is the SubFlow's generated Flow ID: no released SDK lets the parent choose a
  SubFlow Flow ID. The visit service receives that ID as the visit number, and `<visit number>/<run ID>` as the booking reference, so a retried run books again (the TypeScript and Java fakes call the visit number the booking reference).
- A visit that ends without completing (its 21-day timeout, or stopped by the visit team) goes to
  `CloseDeclined` with a reason, like a failed visit, instead of failing the application.
- The Flow gets a Client provider through its constructor, as the example does; the controller
  factory fills a local holder right after it builds the Client (no global setter). Python's
  `RunHomeVisit.execute` is async, so the Registry is built with `allow_async_handlers=True` and
  the controller uses `AsyncClient` (the 1.45.17 Registry rejects an async execute otherwise).
- A withdrawal after the decision reaches a closed run; the controller maps
  `FlowNotActiveOrNotFound` to "already closed, nothing changed".
- Outcome: approved or declined completes gracefully with `{outcome, note}`; a withdrawal sets
  `withdrawn` and returns `ForceFail("application withdrawn: <reason>")`.
