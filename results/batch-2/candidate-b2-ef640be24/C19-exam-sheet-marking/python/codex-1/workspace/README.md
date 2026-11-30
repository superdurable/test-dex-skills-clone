# Exam marking prototype

Python 3.11+; install the pinned released SDK with `uv sync` (or `pip install .`). Start `dexcli dev --open=false --flow-rendering-dir definitions`, then in another terminal run `python controller.py worker`. Use a separate terminal for:

```
python controller.py start SESSION GRADING_NUMBER [GRADING_NUMBER ...]
python controller.py submit SESSION GRADING_NUMBER
python controller.py status SESSION
python controller.py job GRADING_NUMBER
python controller.py regrade GRADING_NUMBER REQUEST_ID
```

The controller is the trusted boundary. Session numbers and grading numbers must be globally unique and nonempty; grading numbers must also be valid Dex AttributeMap keys (no `/`). Use a unique request ID per regrade and repeat it only for the same request. The first batch contains 1–2,000 distinct sheets. The score is a fixed `100`; no service is called.

The session reserves its initial waiting count and identifiers at start. An RPC locks that count and its grading-number map entry, returning `accepted`, `already_accepted`, or `retry_later`. Ten lanes consume the durable channel. A lane starts a separately identified `GradingJob`, waits for it to complete, and records the result. The final lane uses Dex's atomic complete-if-channel-empty decision. Waiting includes messages claimed by a lane until that lane updates the counter. Closed sessions retain their counts. Grading jobs have independent IDs and retained scores.

**Prototype limitations:** Regrades are allowed only after the session has completed, and multiple concurrent regrades are not coordinated with the session license limit. Thus the regrade path does not yet satisfy the 10-sheet limit. Admission races, the full-queue boundary, worker replacement and failure recovery have not been verified against the server. Unique grading numbers across sessions are a caller obligation; violating this can leave a session with a failed grading lane. An uncertain RPC response needs reconciliation using the same grading number; `already_accepted` confirms admission only within the same session. The admission map grows with the session's total accepted sheets. The fixed scoring function has no real-service idempotency or timeout implementation. This prototype is not ready for production use.

The two definitions can be regenerated with:

```
dexcli visualize marking.py --flow MarkingSession --schema-version 2.0 --json --out definitions/session
dexcli visualize marking.py --flow GradingJob --schema-version 2.0 --json --out definitions/grading
```

Ensure `python3` on PATH is Python 3.11 or newer when running the analyzer.
