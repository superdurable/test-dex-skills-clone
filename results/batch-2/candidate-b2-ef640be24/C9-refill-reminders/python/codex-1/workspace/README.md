# Prescription reminders

Python 3.11+; `dex-python-sdk==1.45.17`, `dexcli v1.48.0`. One Flow owns each prescription. Its scalar Attributes hold the status, accepted SMS count and invalid-time flag. The first committed termination wins. The same status lock covers the SMS call and both termination actions; retry lock conflicts. An action is effective when its RPC commits. The process retains closed Flow state in Dex. A stable hash of Flow ID, run ID and reminder number identifies each SMS across retries. The SMS function is a fixed-result stand-in; no external service is contacted.

```
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize reminder_flow.py --schema-version 2.0 --json --out definitions/prescription-reminder
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal:
.venv/bin/python controller.py worker
# In another terminal:
.venv/bin/python controller.py start rx123 +15550000000 '2026-12-01 09:00 Europe/Berlin'
.venv/bin/python controller.py state rx123
.venv/bin/python controller.py refill rx123
# Or, for a different prescription:
.venv/bin/python controller.py stop rx123
```

A prescription ID must uniquely identify one filled prescription lifecycle. Repeat starts with identical input use the same request identity; a different start for the same ID is rejected. The local controller is a demonstration boundary, without authentication; a deployed integration must authenticate and authorize actions and securely route the pharmacy's refill and patient STOP events. Nonexistent or ambiguous local times are treated as unreadable. A valid time in the past is immediately eligible.

## Limits requiring integration work

* The SDK Timer in this release supports relative durations only. The first delay is calculated from the durable Flow start time but starts when the wait is registered, so Worker or server delays between those points make the first reminder late. The subsequent three-day interval starts when the next wait is registered, so processing delays also add drift. This does not meet an exact wall-clock scheduling guarantee under delays.
* A real gateway must implement durable deduplication for the supplied reference and enforce the supplied timeout. Its retention period must cover all possible retries. The fixed function always succeeds and does not simulate timeout or gateway deduplication. Count records confirmed gateway acceptances, not actual handset delivery. An unknown outcome that never resolves can leave the count lower than actual gateway acceptances.
* The lock orders accepted termination RPCs and sends, but it cannot prevent a message already accepted by a gateway before termination from being delivered afterward. Nor can it know about a refill or STOP until the action reaches Dex. Strict prohibition from the instant of an external event requires an atomic, coordinated gateway/consent boundary, including cancellation of in-flight delivery. A timeout can leave an SMS in flight even after the lock is released. This sample cannot guarantee that stronger requirement.
* Retries use Dex defaults; repeated gateway failure can ultimately fail the Flow and needs operational recovery. There is no real gateway, provider reconciliation, user interface, or production authorization in this sample.
