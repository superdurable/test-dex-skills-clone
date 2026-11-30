# Translation process (incomplete)

This is an **incomplete prototype**, not an account intake service. It contains
only a Dex translation Flow, a fixed-result vendor function, and a client-side
controller with start, stop, and retained Attribute reads. The crate uses the
released `dex-sdk` 1.45.8. Run `cargo check`; render its current Flow with
`dexcli visualize src/lib.rs --schema-version 2.0 --json --out /tmp/translation-definition`.
It has no executable Worker bootstrap.

Do not use this prototype for submissions: it does not implement the four
account queues, customer affinity, capacity or concurrency limits, durable
admission retry, graceful account closure or reopening, account counts, or
operator retry. Calling `Controller::start` directly immediately starts a job
and bypasses all of those requirements. The fixed vendor function always
succeeds immediately, so this does not demonstrate a long-running vendor call
or cancellation of a real vendor translation. No real Dex Server journey has
been run.

A complete implementation needs a durable submission Flow per submission, an
account intake per stable account ID, and an independently addressable
translation Flow per translation number. Admission must be idempotent even if
an RPC succeeds but its response is lost; capacity checks, dispatch and closure
need a consistent serialization scheme. It must preserve accepted waiting
work across account closure and reopening, and a close must prevent dispatch
before it waits for active jobs to finish. The relationship between account
slots and independently stopped or retried jobs also needs durable completion
and reconciliation. Those guarantees are not supplied by this prototype.
