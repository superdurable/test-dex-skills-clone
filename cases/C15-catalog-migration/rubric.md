# C15 catalog migration: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/drain-channels/internal` (Go: `internal-drain`; Rust:
`patterns/drain_channels/flow.rs`) and `drain-internal-channels.mdx`.
See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Reading and writing side by side

1. Quote: "reading goes on while earlier records are still being written to the new catalog."
   Required: one decision starts a reader branch and a writer branch together (`GoToMany`). The
   reader publishes what it read to a Channel; the writer consumes from that Channel. Fail: one
   Step that reads a page and then writes it before reading the next (reading waits for writing),
   or a separate Flow per page.
2. Quote: "The old system's export returns records in pages of 500, and fetching a page can take
   up to a minute."
   Required: the reader fetches one page per Step execution and moves to itself with the next
   page cursor (in the Step input), so a retry or restart resumes at the right page. The Step
   sets a heartbeat timeout above one minute (or heartbeats during the call); the default
   heartbeat timeout is one minute. Each export call is time-bounded: the Step's method or
   heartbeat timeout bounds the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`,
   Python async cancellation, or the SDK equivalent) to calls that support it. A per-call
   timeout is not required. For a call that cannot observe cancellation (for example blocking
   I/O in Java, Rust, or synchronous Python), a client timeout is recommended, not scored; note
   its absence in the grader notes. Fail: one Execute that reads all 4,000 pages
   in memory; a new Flow per page.
   Time budget: the provided export call runs up to a minute without heartbeats. The default
   method timeout (2 hours) covers it; an explicit method timeout, if set, is longer than one
   minute. The retry budget is bounded: the default retry policy (4-hour total duration),
   explicit maximum attempts, or a total duration pass. Fail also: the default heartbeat
   timeout with a silent export call (it fails a healthy page fetch and retries it); an
   explicit method timeout of one minute or less; a retry policy explicitly set to never give
   up. Extended 2026-11-27: provided mock services document the call's duration. C15 scores
   from rounds before 2026-11-27 are not comparable on item 2.
3. Quote: "must receive the records in exactly the order the export returned them, because later
   records refer to earlier ones."
   Required: exactly one writer consumes the Channel, one message at a time (`ForOne`), and the
   reader publishes in export order (one message per record, or one per page whose records are
   written in order). Fail: several writer executions consuming the Channel at once; an
   `AtLeast` batch written out of order.
4. Quote: "It accepts the record number as a reference and ignores a repeated write of the same
   record."
   Required: the write call is in the writer's Execute and passes the record number, so a retried
   write is harmless. The provided new catalog deduplicates on `record_number`; the request log
   shows a retried write as `duplicate`, not as a second applied write.
   Changed 2026-11-27: provided mock services.

## Finishing only after every write

5. Quote: "The migration is finished only after every record that was read has been written to
   the new catalog."
   Required: after the reader has published every record, an end marker (sentinel message) is
   published to the same Channel, by the reader's last execution or a finalize Step. The writer
   completes the run only when it consumes the marker. Since the Channel keeps publish order, the
   marker arrives after every record. Fail: the reader completing the run (writes are lost); a
   count comparison in an Attribute that the writer checks with a Timer; `ForceComplete` from the
   reader branch.
6. Quote: "It then reports how many records were read and how many were written."
   Required: the completion output (or Attributes read after completion) carries both counts.

## Visibility

7. Quote: "Librarians need to see, during the migration, how many records have been read and how
   many written."
   Required: a read-count Attribute written only by the reader and a written-count Attribute
   written only by the writer, readable through the Client during the run.

## Controller (client API, read the code)

8. Start with a Flow ID derived from the migration number and read the two counts. To get final
   counts, wait for the completion output or read the counts after the Client reports completion.
   Changed 2026-11-29: accept reading final counts after the Client reports completion. C15 scores from earlier rounds are not comparable on item 8.

## Dex rules

9. No WaitFor mutates or polls an external system (a single read-only, idempotent call is
   allowed); the Channel and Attributes are declared in the persistence schema; Flow types are
   unique in one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- A sentinel represented as a message with an `end` flag or a separate message type on the same
  Channel.
- One message per page instead of per record, if records are written in order.
- Messages that carry a reference to a page kept in an external store (see External stores in
  the grader instructions), instead of the records, if the writer still writes the records in
  export order and the end marker follows the last page on the same Channel.
- Capacity of one run. At the stated volume (2 million records) a slow writer can leave most of
  the export queued in the Channel, and the run's active state can exceed the server's default
  `limits.maxFlowStateBytes` of 64 MiB. A deployment raises that limit or keeps the pages outside
  the run. The reference does neither; do not score a submission for or against it.
