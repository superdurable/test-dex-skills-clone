# Marking sessions — prototype

This is an incomplete prototype. It is **not suitable for production**: it does not implement regrading by an existing grading number, reconciliation of a stopped or failed grading flow, or enforcement of globally unique grading numbers. A duplicate grading number can attach to the wrong existing grading flow; a stopped child can leave its session open indefinitely. The concurrent admission, capacity and close races have not been stress-tested. Do not use it as an exam-board system until these gaps are fixed.

## Assumptions and design

Python 3.11+, Dex Python SDK 1.45.17 and dexcli 1.48.0. The initial batch is nonempty and at most 2,000 sheets. Session numbers are never reused. Each sheet has a globally unique grading number and a sheet identifier; this is an assumption, not enforced. A station uses the same request ID and payload when retrying one submission. There is no UI or external service; the scoring function returns 75. The controller is a trusted local boundary; it has no authentication. Dex retains runs for subsequent state reads.

A session owns a durable FIFO and counts. A single dispatcher starts at most ten independent top-level grading flows. Admission is serialized with the count update, and completion uses Dex's conditional channel drain to resolve the empty-session/late-publish race. Counts include work accepted by RPC but not yet consumed. The grading flow records a score and sends a completion RPC. A grading flow's ID is `grade-<grading-number>`. No Connector is needed for the requested fixed scoring function. This prototype makes no guarantee for a flow stopped before its completion report, or for duplicate grading numbers.

## Local run

Install from the public index (some private mirrors have an older package with the same name):

```sh
uv sync --default-index https://pypi.org/simple
mkdir -p definitions
.venv/bin/python -m compileall -q controller.py session.py grading.py
dexcli visualize session.py --python .venv/bin/python --schema-version 2.0 --json --out definitions/session
dexcli visualize grading.py --python .venv/bin/python --schema-version 2.0 --json --out definitions/grading
dexcli dev --open=false --connectors-mcp=false --zd-data-dir .dex-data --flow-rendering-dir definitions
```

In another terminal run `.venv/bin/python controller.py worker`, and in a third:

```sh
.venv/bin/python controller.py start 123 g1=sheet1 g2=sheet2
.venv/bin/python controller.py submit 123 g3 sheet3 station-request-3
.venv/bin/python controller.py status 123
.venv/bin/python controller.py grade g1
```

Because scoring is instantaneous, the session may finish before a subsequent `submit`. The controller returns `full: retry later` when the tracked waiting count has reached 2,000, and `session ended or not found` when an RPC cannot reach an active session. A lock-conflict or transport error is not a business rejection; retry using the same request ID. Start retries must use the identical batch. The command reports missing and ended sessions together.

The source analyzer reports both definitions valid; the session graph currently has a warning because the imported sheet type cannot drive a Dex Web start form. Start it through the controller.
