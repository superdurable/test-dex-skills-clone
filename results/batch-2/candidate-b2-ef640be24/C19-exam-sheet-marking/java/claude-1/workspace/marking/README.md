# Marking sessions (Dex, Java)

Java 17+, Maven, `io.superdurable:dex-sdk` 1.45.2, `dexcli` 1.48.0 (bundled server-zd 0.1.37).

## Design

| Flow | ID | Role |
| --- | --- | --- |
| `MarkingSessionFlow` | `marking-session-<session number>` | One open session. Counts waiting / grading / graded (and failed). Ends itself when idle. |
| `SheetGradingFlow` | `<session flow id>-sheet-<n>` (the grading number) | Grades one sheet through the scoring service, then reports to its session. |

- Stations call RPC `submitSheets`. It locks `waiting-count` + `next-sequence`, accepts sheets while fewer than
  2,000 wait (others get `SEND_LATER`), and publishes each accepted sheet to the `sheets-waiting` Channel.
- The single looping step `DispatchSheets` waits on `AnyOf(sheets 1..freeSlots, finished)`. It never takes more
  sheets than free slots, so at most 10 sheets of a session are graded at once. It starts one grading Flow per sheet
  (idempotent start) and counts finished ones (idempotent by grading number).
- End of session: when waiting = 0 and grading = 0 it returns `forceCompleteIfChannelsEmpty(sheets, finished)`.
  A sheet accepted at that moment makes the Channel non-empty, so the session stays open and grades it. A sheet sent
  after the end hits a closed Flow and is refused as `SESSION_ENDED` (`UNKNOWN_SESSION` if the number never existed).
- Scoring that fails 5 times (or runs out of 12 h) ends the job as `FAILED`; the session counts it under `failed`
  so it can still end. Scoring may take up to 1 h per sheet (method and heartbeat timeout 2 h).
- No regrade is built here: the existing regrade tool works on the grading number (`SheetGradingFlow` Flow ID).

Controller (`MarkingController`): `startSession`, `submitSheets`, `getSessionProgress`, `getGrading`.
External services are stand-ins: `MarkingApp.FIXED_SCORING` (always 42/50).

Known limits: a station that times out and resends a sheet gets it graded twice (sheets have no dedupe key);
under heavy contention on one session the controller retries lock conflicts for ~1.5 s, then answers `SEND_LATER`.
`dexcli dev` grades about 6 sheets/s with instant scoring (grading speed is irrelevant with real scoring times).

## Commands

```bash
mvn -q compile                                   # build
mvn -q dependency:copy-dependencies -DoutputDirectory=target/libs
dexcli dev --open=false                          # local Dex Server (8801) and Dex Web (8802); keep running
CP="target/classes:$(ls target/libs/*.jar | tr '\n' ':')"
java -cp "$CP" com.examboard.marking.MarkingDemo localhost:8801   # start, burst, read, refuse after end
# Flow graphs (FDG 2.0), must say valid: true
for f in MarkingSessionFlow SheetGradingFlow; do
  dexcli visualize src/main/java/com/examboard/marking/$f.java --schema-version 2.0 --json --lint app --out target/fdg/$f
done
```
Use the ports `dexcli dev` prints if 8801 is taken.
