# Catalog migration

A `CatalogMigration` Flow owns one migration number and branch. Start is the only user action; status is a read. The controller uses a stable Flow ID and a request ID derived from both start facts. Retrying the same start returns the same run; reusing a number for a different branch is rejected. No UI or external service is used.

The reader fetches pages sequentially and commits each page to a durable FIFO together with the read count. It immediately fetches the next page while the one writer drains the FIFO. The writer checkpoints after each call, increments its own durable count, and only then schedules the next record. The last page is a FIFO end marker: completion occurs only after it is drained, and the result contains both counts. Either branch failing fails the Flow rather than reporting an incomplete migration as successful. Progress is available from the two Attributes, including after completion.

The supplied fixed functions produce two pages of 500 and 3 records and accept every write. They do not persist a destination catalog. To integrate real systems, replace those functions and preserve these contracts:

* The export provides a stable, repeatable snapshot and page order for a branch throughout retries; page numbers start at zero, non-final pages contain 500 records, and the final page is marked explicitly. Each record's number is unique within the migration. The export is available until reading completes. There is no automatic shutdown-date scheduler in this sample.
* Destination calls use the record number as their idempotency reference, scoped appropriately to the migration. A successful response, including a duplicate response, must mean the record is already applied before the next record is submitted. Transport timeouts and retries must preserve that ordering guarantee even if the first attempt's outcome is uncertain. Both service calls must honor cancellation and their bounded timeouts.
* Real adapters should preserve the full record payload, enforce suitable payload limits, and use durable service-side deduplication. Fixed stubs do not prove provider semantics. The workflow can hold up to 4,000 pages in Dex if reading outpaces writing; provision and measure Dex storage, message sizes, throughput, retention, and history for the actual record size and 2 million record workload. Each write has its own durable Step, so a large migration entails at least 2 million write Step executions.

The runtime uses Python 3.11+ and the released `dex-python-sdk` 1.45.16. Install from public PyPI if a configured package mirror lacks this version:

```sh
python3 -m venv .venv
.venv/bin/pip install -i https://pypi.org/simple -r requirements.txt
mkdir -p .dex-dev/definitions
dexcli visualize migration.py --schema-version 2.0 --json --out .dex-dev/definitions/catalog --python .venv/bin/python
dexcli dev --open=false --flow-rendering-dir .dex-dev/definitions --zd-data-dir .dex-dev/data
```

In another terminal run `.venv/bin/python controller.py worker`. In a third terminal:

```sh
.venv/bin/python controller.py start MIGRATION-1 central
.venv/bin/python controller.py status MIGRATION-1
```

The controller defaults to `127.0.0.1:8801`; supply `--server ADDRESS` before the subcommand if Dex chooses another port. Keep the worker running while work remains. The sample uses no authentication; secure the server and controller boundary before real use. The local Dex Web is a development inspection tool.
