# Regional budget revision round

A single Dex Flow owns one round. It fans out department checks, then uses one durable Channel token to serialize open, compute, and save across departments. Each stage is a separate Step with two attempts; failure recovery and the obsolete path return the token and report their outcome to a Join. The Join saves a report Attribute and completes the Flow. A failed save retries with the computed result in its Step input. The controller starts the Flow and reads that retained report; there are no other human actions or UI.

## Run

Requires Python 3.11+ and `dexcli` (verified with CLI 1.48.0 and Python SDK 1.45.17).

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$(dirname "$(command -v python3.12)"):$PATH" dexcli visualize budget.py --schema-version 2.0 --json --out definitions/budget
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In a second terminal, use the Server address printed by `dexcli dev`:

```sh
.venv/bin/python controller.py example.json --server 127.0.0.1:8801 --round-id quarter-example
```

The controller runs a pull Worker until the round closes and prints the Flow and run IDs and the report. Keep it running for the duration of a real round; if it exits, restart a compatible Worker and use Dex's retained state. For a new round choose a new ID. Reusing the same ID and request ID reconnects to the same run; never reuse it for different input. Dex Web is available at the URL printed by `dexcli dev` and can inspect runs and the graph.

`example.json` exercises two saves, an obsolete adjustment, and permanent open and save failures. Flags are optional booleans; when set, fake failures occur on both attempts. Amounts and balances are integer units. Department names must be unique and nonempty, and the controller accepts up to 100 departments. An empty list completes immediately. There is no manual approval action: the department approval service is represented by a fixed successful function. A rejected or exhausted approval is recorded as failed, with no application timestamps because it never entered the spreadsheet section.

Application start is the token handoff immediately before the first open attempt; finish is when the outcome is recorded. Timestamps are UTC observations, not scheduling inputs. The report is sorted by department; application order is unspecified. The balance is Flow state and represents the fake spreadsheet, so this example assumes one isolated shared balance per round and no overlapping rounds or outside spreadsheet writers. A real shared spreadsheet integration would need cross-round coordination, provider-side idempotency and reconciliation for uncertain save outcomes, and real service timeouts. Fake calls are deterministic and have no external side effects. Nothing contacts actual approval or spreadsheet services.

The maximum of 100 limits dynamic fan-out. The worker permits 128 concurrent tasks and has 128 service threads, so all department checks can run concurrently. The fixed retry time budgets accommodate calls lasting up to four hours for approval and 15 minutes for computation; the open and save budgets are one minute each. A failure in the token handoff itself is recovered with the same release path. Dex does not guarantee token acquisition order.
