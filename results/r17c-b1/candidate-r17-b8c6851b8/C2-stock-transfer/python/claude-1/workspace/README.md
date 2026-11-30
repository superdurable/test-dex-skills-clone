# Warehouse transfers on Dex (Python, sync SDK)

Install: `pip install .` (deps in pyproject.toml). Needs `DEX_TEST_SERVICES_URL`.

    dexcli dev                                   # or any Dex server; pass --dex-address HOST:PORT
    python controller.py --dex-address 127.0.0.1:8801 worker
    python controller.py start ID PRODUCT SOURCE DEST QTY [NOTE]
    python controller.py status ID               # status: in_progress|completed|refused|failed
    python controller.py wait ID [SECONDS]

Flow: `transfers/flow.py` (one Flow per transfer, Flow id `transfer-<ID>`).
Assumptions: stock check is the first Step (refusal changes nothing; quantity <= 0 is also refused).
Each stage retries up to 1h (Dex retry total duration; the last attempt may overrun by one call).
On exhaustion a per-stage compensation Step reverses the failed stage (it may have applied before a
timeout) and all earlier ones, in reverse order, retrying up to 1 day, then sets status failed. If that
day runs out, status is still set to failed with a detail asking for manual reconciliation.
All references are `<ID>:<stage>` / `<ID>:<stage>:reversal`, so repeats are no-ops. The `transfer-stage`
attribute shows the last committed stage. Transfer ids must be unique per transfer; restarting with the same ID is deduplicated.
