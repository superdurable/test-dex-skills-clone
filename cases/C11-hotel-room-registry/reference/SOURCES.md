# C11 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock property
management and key-card services (`services.json`, served by `harness/mock-services/`) over HTTP
at `DEX_TEST_SERVICES_URL`. The TypeScript and Java references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## Sources per language

| Language | Entity store | Step completion | Revision wait |
| --- | --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/entity-store/user-profile-flow.ts`, `controller.ts` | `examples/typescript/src/patterns/wait-for-step-completion/wait-for-step-completion-flow.ts`, `controller.ts` | `examples/typescript/src/products/job-post/job-post-flow.ts`, `controller.ts` |
| Python | `examples/python/dex_examples/patterns/entity-store/user_profile_flow.py`, `controller.py` | `examples/python/dex_examples/patterns/wait-for-step-completion/wait_for_step_completion_flow.py`, `controller.py` | `examples/python/dex_examples/products/job-post/job_post_flow.py`, `controller.py` |
| Java | `examples/java/src/main/java/io/superdurable/dex/patterns/entitystore/UserProfileFlow.java`, `EntityStoreController.java` | `.../patterns/waitforstepcompletion/WaitForStepCompletionController.java` and its Flow | `.../products/jobpost/JobPostingFlow.java`, `JobPostingController.java` |

Shared setup for the SQL table: `examples/entity-store/` (PostgreSQL, `entityStore` config).
Start identity: `skills/dex-sdk/references/core/error-handling.md#start-identity-and-duplicate-starts`.

## Intended design

`HotelRoomFlow` (Flow ID `room-<hotelCode>-<roomNumber>`, Attribute Store `entityStore`):

1. `IssueRegistrationNumber` (unlocked): calls the property management system with
   reference `<flowId>-registration` for the registration number (added 2026-11-26); goes to
   `SaveRoomRecord` with the number. Changed 2026-11-26 (r8): the update RPCs take the revision
   lock, so the property call no longer runs under it.
   `SaveRoomRecord` (revision lock): re-checks that no record is saved, writes the number, the
   projected Attributes from the input, and `revision = 1` in one commit; goes to `SetUpKeyCards`.
2. `SetUpKeyCards`: key-card call with reference `<flowId>-keycards`; writes the key-card
   result and increments `revision` under the revision lock; moves to `KeepRoomOpen`.
3. `KeepRoomOpen`: waits on nothing that ever fires (or a long-lived wait on a close Channel), so
   the Flow stays open for RPCs. Phase B picks the idiom the SDK uses for RPC-only Flows.
4. RPCs `updateRoomStatus`, `updateHousekeepingNotes`, `updateRateClass`: lock `revision`,
   validate, write, increment. `describeRoom` read-only.

Controller: `registerRoom` = `startFlow` with Request ID = hash of the full details and a
reuse policy that rejects duplicates, then `waitForStepCompletion(SaveRoomRecord)`;
already-started with the same Request ID -> return existing; otherwise refuse. `watchRoom` =
`waitForAttributeMatch(revision > seen)` then describe.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Every change through the room's own record | Entity Flow per room, RPC writes |
| Analysts query SQL, never write, seconds of delay fine | Attribute Store projection selected at start |
| Return once the record with its registration number is saved; key cards take minutes | Property call in an unlocked first Step, record saved by a short locked Step, then wait for Step completion on the save Step |
| Property system takes a caller-chosen reference; repeats return the same number | Reference `<flowId>-registration` in Execute, so a retried Step gets the same number |
| Same details -> existing room; different -> refused | Stable Flow ID + Request ID + reuse policy |
| Same room changed at the same moment, told to try again | RPC Attribute lock, conflict surfaced |
| Screen refreshes on any change, may skip states | Revision watermark + `waitForAttributeMatch` |

## Stage B

Written 2026-11-24 against released packages, versions read from the registries. Dex sources
and docs read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`; the example paths
above are unchanged there.

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central `maven-metadata.xml` |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm ci`, `tsc -p tsconfig.json --noEmit` | pass: `src/hotel-room-flow.ts`, no diagnostics |
| Python | `reference/python/` | pass: venv install of `dex-python-sdk==1.45.17`, import, `Registry([flow])`, compileall | pass: `hotel_room_registry/hotel_room_flow.py`, no diagnostics |
| Java | `reference/java/` | pass: `mvn compile` (release 17) | pass: `HotelRoomFlow.java`, no diagnostics |

All results from `harness/objective-checks.sh <dir> <lang>`.

APIs confirmed in each installed release before use:

| Need | TypeScript 1.45.16 (`dist/src/*.d.ts`) | Python 1.45.17 (`site-packages/dex`) | Java 1.45.2 (`javap` on the jar) |
| --- | --- | --- | --- |
| Projection marking | `Attribute.syncToAttributeStore()` (`persistence.d.ts`) | `Attribute(..., sync_to_attribute_store=True)` (`attribute.py`) | `Attribute.syncToAttributeStore()` |
| Store selected at start | `StartFlowOptions.configOverride.attributeStoreNames` (`options.d.ts`) | `FlowConfig(attribute_store_names=[...])` (`flow_config.py`) | `FlowConfig.Builder.attributeStoreNames(String...)` |
| Request ID, attach, reuse policy | `requestId`, `ignoreAlreadyStarted`, `idReusePolicy: IdReusePolicy.DISALLOW` | `request_id`, `ignore_already_started`, `IdReusePolicy.DISALLOW` (`flow_options.py`) | `StartFlowOptions.Builder.requestId/ignoreAlreadyStarted/idReusePolicy`, `IdReusePolicy.DISALLOW` |
| Already started | `FlowAlreadyStartedError` (`errors.d.ts`) | `FlowAlreadyStartedError` (`runtime_errors.py`) | `exceptions.FlowAlreadyStartedException` |
| Step completion wait | `Client.waitForStepCompletion` + `StepExecutionId.of` | `Client.wait_for_step_completion` + `StepExecutionId` | `Client.waitForStepCompletion` + `StepExecutionId.of` |
| Greater-than wait | `waitForAttributeMatch` + `AttributeMatch.greaterThan`; a `bigint` operand encodes as `intValue` (`value-mapper.js`) | `wait_for_attribute_match` + `AttributeMatch.greater_than` | `waitForAttributeMatch` + `AttributeMatch.greaterThan` |
| RPC lock | `@rpc({ lockAttributes: [revision.lock()] })` (`rpc.d.ts`) | `@rpc(lock_attributes=(REVISION.lock(),))` | `@RPC(lockAttributes = {"revision"})` |
| Step lock | `StepOptions.executeLockAttributes` (`step.d.ts`) | `StepOptions(execute_lock_attributes=...)` (`step.py`) | `StepOptions.Builder.addExecuteLock(AttributeLock.of(...))` |
| Lock conflict | `RpcLockConflictError` | `RpcLockConflictError` | `exceptions.RpcLockConflictException` |
| Keep the Flow open | `deadEnd()` (`step.d.ts`) | `dead_end()` | `StepDecision.deadEnd()` |

No needed API is missing from a pinned release.

Notes:

- Keep-open idiom (left to phase B): `RecordKeyCardResult` returns DeadEnd. Skills `core/step.md`
  (Step decisions) says a Flow with no active Steps and no pending GracefulComplete keeps
  running while RPCs can still move it, so no `KeepRoomOpen` Step, Channel, or Flow timeout is
  needed. The Flow stays active, which `waitForAttributeMatch` requires.
- Admission: Flow ID `room-<hotelCode>-<roomNumber>`, Request ID `register-room-<sha256>` over
  all six registration fields in a fixed order, `ignoreAlreadyStarted`, explicit `DISALLOW`. A
  repeat with the same details attaches to the existing run and still waits for
  `SaveRoomRecord`; different details get the already-started error, returned as a refusal.
  No read happens before the start.
- The details are start input, not initial Attributes: `SaveRoomRecord` writes the projected
  Attributes and `revision = 1` under the revision lock, then moves to `SetUpKeyCards`.
- Property system (added 2026-11-26, rubric item 4): `SaveRoomRecord` first calls
  the property management system with reference `<flowId>-registration`. Python calls the
  provided service (`property_management_service.py`); TypeScript and Java still call the
  in-process `FakePropertyManagementSystem` (`property-management-service.ts`,
  `FakePropertyManagementSystem.java`), which derives the number from the reference. Either way
  a retry with the same reference gets the same number. It writes `registration_number` (projected, `TEXT` column) with the record. The
  call holds the revision lock for a few seconds; RPCs refuse at revision 0 anyway. The Step
  keeps default timeouts: a few-second call fits the default heartbeat timeout. The Request ID
  hash is unchanged, because the number comes from the Flow, not from the input. Java
  `SaveRoomRecord` became an inner class to reach the service. Re-checked 2026-11-25: all three
  objective checks pass (compile and visualize, no diagnostics, dexcli 1.48.0), and each
  language builds its Registry with both services (fakes then; Python now uses the provided
  services). There is no live run: the start selects the
  PostgreSQL Attribute Store.
- Key cards take minutes, so the provider call holds no lock: `SetUpKeyCards` calls the key-card
  service (Python: the provided service; TypeScript and Java: a fake) with reference `<flowId>-keycards` and passes the result to `RecordKeyCardResult`,
  which takes the revision lock, writes the key-card result, and increments `revision` in one
  commit. Front-desk changes during the setup do not conflict.
- Store name `roomStateStore` (SOURCES leaves it as `entityStore`, the example's name);
  `attribute-store.yaml` maps it to `public.room_states` with `rowKey:
  room-{hotel_code}-{room_number}`, and `room_states.sql` creates the table plus the server-zd
  fencing table. The controller accepts only letters and digits in the hotel code and room
  number (`isRoomIdentifier` / `is_room_identifier`), refuses other registrations, and
  `roomFlowId` throws for them, so two rooms never share a Flow ID and the rowKey splits
  exactly.
- `SetUpKeyCards` sets a 15-minute method and heartbeat timeout, 3 attempts, and a 1-hour
  retry total duration: the provider call is silent for minutes, and the default heartbeat
  timeout would fail it. Exhausted retries go to `RecordKeyCardFailure`, which writes
  `key_card_error` (projected) and advances `revision` under the lock, so the room stays open.
- Timestamp validation differs slightly by language (Java requires an offset); it is not
  scored. `revision` is not
  projected. `last_cleaned_at` is a string Attribute, so its column is `TEXT`: the server SQL
  type table maps strings to character columns and only SDK datetime values to `TIMESTAMPTZ`.
- "Last cleaned" is a business fact: `updateRoomStatus` takes `cleanedAt` from the device and
  requires it for `cleanAndVacant`; no handler reads the wall clock.
- An unset int64 Attribute reads as 0 (TS `0n`, Python `0`; Java may return null), so update
  RPCs treat revision 0 as "record not saved yet" and refuse.
- Lock conflicts are returned as "try again" without an automatic retry, as the prompt asks.
- Java: the start input type is nested in `HotelRoomFlow.java` (as
  `Flow<HotelRoomFlow.RoomRegistration>`); a separate file gave the analyzer warning
  `start_input_unresolved`. TS writes the status type as an explicit string union for the same
  reason.
