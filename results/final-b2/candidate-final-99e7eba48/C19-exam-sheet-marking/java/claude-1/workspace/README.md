# Marking sessions (Dex, Java)

Java 17+, Maven, `io.superdurable:dex-sdk:1.45.2`, dexcli 1.48.0-dev.

- `MarkingSessionFlow` – one run per session (Flow ID `marking-session-<sessionNumber>`).
- `SheetGradingFlow` – one top-level run per sheet (Flow ID = grading number `grading-marking-session-<n>-<sheetId>`), calls `ScoringService`.
- `MarkingController` – start session, submit sheet, read counts, read one grading.
- `MarkingApp` – scripted demo; `ScoringService.Fixed` is the fixed-result stand-in.

Run: `dexcli dev`, then `mvn compile exec:java -Dexec.mainClass=org.examboard.marking.MarkingApp -Dexec.args=<server address>`.
Tests (real server): `DEX_SERVER_ADDRESS=<addr> mvn test`.
Flow graph check: `dexcli visualize src/main/java/org/examboard/marking/<Flow>.java --language java --json --out build-fdg/<Flow>`.
