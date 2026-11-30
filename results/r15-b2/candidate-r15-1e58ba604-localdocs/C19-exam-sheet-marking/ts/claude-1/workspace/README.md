# Marking sessions (Dex, TypeScript)

- `src/session.ts` – `MarkingSessionFlow` (Flow ID = session number): admission RPC, 10 grading slots, auto-end.
- `src/grading.ts` – `GradingFlow` (Flow ID = grading number `grading-<session>-<sheet>`), calls `POST $DEX_TEST_SERVICES_URL/scoring/scores`.
- `src/controller.ts` – start session, submit sheets, read counts/sheet. `src/main.ts` – tiny JSON HTTP wrapper.
- Run: `DEX_FLOW_SERVICE_ADDRESS=<dex addr> DEX_TEST_SERVICES_URL=... npm start` (PORT defaults to 3000).

## Assumptions
- Grading number = `grading-<session>-<sheetId>`; the sheet ID is unique within a session, and resending a known sheet answers `duplicate` (not counted twice).
- Waiting list (2000) is held in two Channels (Dex caps one at 1000). A full session answers `full` per sheet: send again later.
- All counters change under one lock. The admission RPC fails fast on a lock conflict; the controller retries ~12 times with backoff, then answers `retry-later: busy`. A session still opening answers `retry-later: opening`.
- A grading job that ends without a score (permanent 4xx from scoring, or retries exhausted) counts as `failed`, not graded; it is neither waiting nor being graded, so the session can end.
- The first batch is limited to 2000 sheets. Session numbers are not reusable. Ended sessions stay readable for Dex's retention (7 days).
- Verified locally against `dexcli dev` (own ports/data dir, stopped by PID): 10 concurrent max, duplicates, unknown session, auto-end, refusal after end. Not tested: 2000-sheet full case, worker crash.
