# Translation service: implementation handoff

Status: blocked before implementation. The released Python SDK available from
PyPI is `dex-python-sdk==0.0.1`; its wheel lacks `dex.dex_api`, which its
`dex.worker_service` imports. Consequently a Worker cannot be imported. This
package also exposes the older ObjectWorkflow/WorkflowState API, whereas the
installed Dex 1.48 guidance describes Flow/Step and pull Workers. No source
checkout or unreleased dependency has been substituted for the requested
released package.

Reproduce with Python 3.12:

```
python3.12 -m venv .venv
.venv/bin/pip install dex-python-sdk==0.0.1
.venv/bin/python -c 'from dex.worker_service import WorkerService'
```

The last command fails with `ModuleNotFoundError: No module named 'dex.dex_api'`.
`pip index versions dex-python-sdk` lists only 0.0.1 in this environment.

## Intended model and assumptions

- A submission starts a durable top-level translation Flow with a unique
  submission/translation number. Its input includes the customer, document
  reference, and deterministic account assignment. A stable hash of a canonical
  customer ID maps to one of four accounts; changing the hash or account set
  would require a migration to preserve glossary affinity.
- One durable account coordinator owns each account's admission and counters.
  Its 500-entry waiting capacity and 25 running permits are independent. A
  translation retains its durable submission while admission is refused and
  retries admission automatically using a durable wait. Admission and release
  must be idempotent by translation number, including uncertain RPC outcomes.
- Closing intake atomically prevents further starts; already running work drains.
  Waiting work remains durable and does not start until a later submission
  reopens intake. The coordinator must serialize close, reopen, admission, and
  permit grants. Its closed/drained state is the requested shutdown; if actual
  Flow termination is used instead, start/close races require a generation and
  atomic empty-channel closure protocol.
- The vendor stub returns a fixed successful result. A real vendor integration
  must use the translation number as an idempotency key and reconcile uncertain
  outcomes, because calls may be repeated after worker or server failure.
- Stop must release either a waiting slot or running permit exactly once and
  reconcile externally stopped or failed translation Flows. Merely stopping a
  child Flow cannot run its cleanup, so the coordinator needs a durable
  reconciliation path. Retry must preserve identity and obey the same capacity
  rules. Counts come from the account coordinator's durable state.
- The minimal controller should start the Worker and four coordinators, submit,
  close, retry, stop, and read account and translation state. It must use the
  released SDK's actual typed APIs and handle duplicate starts and uncertain
  results. No UI or real provider connection is required.

These are design notes, not an implementation or evidence that the invariants
have been verified. Once a compatible, complete released Python package is
available, implement and exercise capacity, retry across restart, close/reopen,
stop/reconciliation, and both counters against a real Dex Server.
