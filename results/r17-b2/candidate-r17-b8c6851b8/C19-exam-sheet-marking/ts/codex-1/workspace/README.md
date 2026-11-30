# Exam marking with Dex

A marking session owns intake, the FIFO waiting list, ten grading reservations, and the progress totals. Admission and slot release serialize on the same Dex Attribute lock. Releasing the last slot closes the session in the same commit when the queue is empty. Long-running scoring and cross-Flow calls run outside that lock.

Each grading number identifies a separate Dex Flow. It stays available for lookup and regrading, with one scoring revision active at a time. Regrades open after initial marking ends. A separate queue per session applies the same ten-slot license to regrades and preserves the original session's totals. A failed scoring revision releases its slot and appears in the failed count. A marker can regrade it after the session ends.

## Controller contract

| Request | Result |
| --- | --- |
| `POST /sessions` with `{"sessionNumber":"S-1","sheets":[{"sheet_id":"SH-1","candidate_number":"C-1"}]}` | `202` with `sessionNumber` and `gradingNumbers` in input order. The batch must contain 1–2,010 sheets. The first ten reserve grading slots immediately. |
| `POST /sessions/S-1/sheets` with `{"sheet_id":"SH-2","candidate_number":"C-2"}` | `202` with `gradingNumber`, `429` with `session_full` and `Retry-After`, `410` with `session_ended`, or `404` for an unknown session. |
| `GET /sessions/S-1` | `200` with `sessionNumber`, `status` (`open` or `ended`), `graded`, `grading`, `waiting`, and `failed`. The grading count includes reserved slots awaiting their worker or result. |
| `GET /gradings/{gradingNumber}` | `200` with the sheet, session, revision, and result or current grading status. A queued first grade becomes readable once dispatched. |
| `POST /gradings/{gradingNumber}/regrade` | `202` with the same `gradingNumber` and requested `revision`. The original session must have ended, and the previous revision must have finished. A full regrade queue returns `429`. |

Each sheet submission represents one grading job. Repeating an identical batch start replays that start. For a single-sheet submission with an uncertain network outcome, repeat the same body and optional `Idempotency-Key` within Dex's request-ID retention window. After a definitive full response, retry later with a new key. Session numbers are unique for the lifetime of their records, and ended sessions remain readable for the Dex Server's configured retention period.

## Run locally

Use Node.js 22 or 24, a Dex Server, and the scoring URL supplied in `DEX_TEST_SERVICES_URL`. Install and build with:

```sh
npm ci
npm run build
```

With `dexcli` installed, `npm run check` also validates and renders both Flow definitions. To use a local Dex Server, select two unused ports and a state directory for this application. For example, in one terminal:

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex-local/state" --connectors-mcp=false --open=false
```

In another terminal, with `DEX_TEST_SERVICES_URL` exported:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=13000 npm start
```

The controller binds to loopback and uses the specified Dex Server. The defaults are Dex at `127.0.0.1:8801`, controller port `3000`, and a BlobCache directory of `.dex-local/blob-cache`. Set `DEX_BLOB_CACHE_DIR` to select a different cache directory. The controller is intended for trusted local callers.

```sh
curl -sS http://127.0.0.1:13000/sessions \
  -H 'Content-Type: application/json' \
  -d '{"sessionNumber":"S-1","sheets":[{"sheet_id":"SH-1001","candidate_number":"C-1001"}]}'
curl -sS http://127.0.0.1:13000/sessions/S-1
```

Scoring calls can last an hour. Dex retries ambiguous scoring failures with a delay longer than the scoring deadline to avoid overlapping calls for the same revision. The scoring contract has no result lookup or deduplication guarantee. If a scoring response is lost, the service may receive a later repeat of that call. The job stores a single committed outcome per revision.
