# Library catalog migration

One Dex Flow owns one migration number and one branch. The controller starts it, reads durable progress, and waits for its final report; there are no other requested user actions or UI. The reader fetches pages independently of the single FIFO consumer, which writes each page one record at a time. Page publication and the read count commit together. The writer checkpoints after each call, commits the written count at page boundaries, and completes only after consuming the final page. A retry can repeat the most recent call, so the actual destination must deduplicate by migration number and record number. Counts reflect committed work, and may lag by up to one page while a page is being written.

Assumptions: migration numbers are globally unique and cannot be reused; the branch export is a stable snapshot and the same page can be fetched again; pages are read in sequence because the export does not promise safe concurrent page reads; a short page (including an empty page after an exact multiple of 500) ends the export. The fixed export returns 1,201 records; fixed writes always succeed. The real service adapters must preserve ordering, stable snapshot and idempotency semantics, enforce the call timeouts, and return failures for unsuccessful calls. The shutdown date is an operational deadline, not a timer that discards unread data. No services are contacted by these stubs.

The FIFO may hold the entire unread backlog (up to 4,001 pages) while the destination is slower. Provision Dex's active-state and value limits, storage, and retention for actual record sizes; validate those limits and throughput with representative two-million-record exports before production. Each page must fit Dex's serialized-value limit. Records and histories may contain catalog data. The demo makes no authorization claim; restrict access to the controller and Dex Server at a trusted boundary.

## Run locally

Requires Python 3.11+ and dexcli 1.48.0; the released SDK is pinned in requirements.txt. Use a dedicated virtual environment and a Dex Server compatible with the SDK.

```sh
python3.12 -m venv .venv312
.venv312/bin/pip install -r requirements.txt
./check.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal, use the server address printed by dexcli:
.venv312/bin/python controller.py --server 127.0.0.1:8801 worker
# In another terminal:
.venv312/bin/python controller.py --server 127.0.0.1:8801 start 1001 central
.venv312/bin/python controller.py --server 127.0.0.1:8801 status 1001
.venv312/bin/python controller.py --server 127.0.0.1:8801 wait 1001
```

`wait` has a five-minute client wait, not a Flow deadline; invoke it again if it times out. Start uses a stable Flow ID, stable request ID and disallows reuse. Failed/exhausted Steps fail the Flow; inspect Dex Web for the failure. The retry budget is finite, so an operator must investigate a failure and arrange recovery before replacing stubs with real services. A real integration needs an operational recovery procedure and scale testing. No Connector is needed for the requested fixed functions.

Design: one Flow per migration, two parallel branches, a typed FIFO page Channel, and independent scalar counts. There are no cross-Flow calls or user RPCs. The reader is the sole writer of the read count and the importer is the sole writer of the written count. The writer waits for one page at a time, never schedules concurrent writes, checkpoints each success, and derives the completed count from the page offset. The Flow retains its output and Attributes after completion. Keep Flow, Step, persistence and payload names compatible for open runs.
