# Purchase order decision

Python 3.11+ and a compatible Dex Server are required. Install the exact SDK and locked dependencies with `uv sync --locked`. Start `dexcli dev -open=false -connectors-mcp=false`, then in a separate terminal run `uv run python controller.py worker`. The worker must remain running.

```sh
uv run python controller.py start PO-1 --supplier supplier-a --goods bolts --request-id start-PO-1
uv run python controller.py state PO-1
uv run python controller.py confirm PO-1 --note 'Delivery next week'
uv run python controller.py decline PO-1 --note 'Out of stock'
uv run python controller.py cancel PO-1
```

Use one stable, unique order ID for each order and the same request ID for retries of a single start. IDs cannot be reused. The action response means the message was submitted, not that it won; read `state` for the durable outcome. A late action can be accepted while the final step is still running, but cannot change the selected outcome. A closed order remains readable for as long as Dex retains its run. Notes must contain 1–500 characters, including at least one non-whitespace character. The fixed-result fulfilment and close functions are placeholders and do not call services. Replace them with idempotent integrations using the supplied key before relying on external effects. The controller is a local example; it has no authentication or authorization and must be placed behind a trusted boundary for real supplier and buyer access.

The Flow owns a single order, with channels for confirmation, decline and buyer cancellation and one 48-hour timer. It commits the selected outcome before invoking the appropriate fixed-result function. When multiple conditions are already ready, their declaration order is confirmation, decline, buyer cancellation, timer. The Flow retains the outcome in a Dex Attribute; no external database or UI is used.

## Timing limitation

This implementation does **not** provide a strict 48-hour cutoff measured from order placement, nor does it guarantee chronological ordering of events that are simultaneously ready. Dex starts the timer when the server commits the initial wait, which may be later than the start. The timer may fire after its deadline, and a message committed after the deadline can win before it fires. Dex chooses the first declared ready condition when multiple channels are ready, even if an earlier decline was queued before a confirmation. These are material limitations against a strict first-arrival deadline. The released timer API cannot express the stronger guarantee by itself; a trusted timestamped ingress and an authoritative deadline arbiter would be needed to resolve it. See the [Dex Server timer semantics](http://127.0.0.1:48731/reference/server/runtime-data#timer-firing-time).

## Verification

Run `./check.sh` for Python compilation and an FDG 2.0 analysis. With a real local Dex Server and worker, the confirmation, decline, buyer cancellation, late response, and skipped timer paths were exercised. Skipping the timer tests its branch; it does not demonstrate a strict real-time deadline or the ordering of concurrent submissions.
