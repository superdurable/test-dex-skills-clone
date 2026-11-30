# Visa application process design

One Flow per application number owns the application and its lifecycle. The
start request contains the application number, traveler and documents; the
caller supplies a stable request identity derived from the complete request.
The portal submission reference is the Flow ID and must be reused on every
attempt. No credentials or real external services are used.

The intended states are submitting, submission failed, checking, check overdue,
refused, awaiting pickup, completed, and expired. The security status is a
separate value: received, in review, approved, or refused. A check overdue
escalation does not reset the 14-day legal deadline.

Submission requires at most five attempts, a stable portal reference, and a
failure route that records the failure and notifies staff. On success, checking
starts from the returned case number. A durable three-day deadline escalates
when the check remains unfinished; approval opens a pickup-slot action, and
refusal records the refusal. The whole Flow has a 14-day timeout handler which
records expiry, withdraws any case (including reconciling a submission whose
response was lost), and notifies the traveler. External operations must be
bounded and idempotent.

A long-running polling Step can report each *observed* status change through a
Stream, while a durable Attribute provides the current value to later readers.
A Stream alone is best effort and cannot be the source of truth. Dex commits
Attribute writes at the end of an Execute invocation, so the long-running
polling Step needs a separately committed state update for each observation.
That update must be serialized against overdue, terminal, and timeout changes;
retries must not reintroduce a stale status after a later decision.

The portal provides no change notifications or status history. Consequently,
changes that occur and reverse between lookups are unobservable; even an
observed change is delivered only after the next lookup. A requirement to see
*every actual change as it happens* requires a portal event feed or history and
cannot be achieved with status lookups alone.
