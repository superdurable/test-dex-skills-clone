# Quarterly budget revision

A Dex Flow runs one round. Each department check is a parallel Step and publishes its approved adjustment to a durable Channel. Exactly one consumer takes an item and advances through open, compute, and save before starting the next consumer. Thus the draft always starts from the last committed save. A failure route after two attempts records the outcome and returns to the queue; an obsolete computation does the same without saving. The report and simulated balance are retained Flow Attributes. Timestamps are UTC and bracket application, excluding the approval wait. An empty list finishes immediately. Department names must be unique.

The approval function always approves. Spreadsheet functions are deterministic simulations; the saved balance is modeled by a Dex Attribute, not a real spreadsheet. Integers represent whatever fixed unit finance chooses (for example cents). The fake service flags `fail_open`, `obsolete`, and `fail_save` default to false; failure flags fail both attempts. No human action is needed in this scenario, so the controller starts the round and reads the completed report; there are no approval buttons or RPC actions to trigger.

## Run

Requires Python 3.11 or newer, `dexcli`, and a compatible local Dex Server. In one terminal:

```sh
dexcli dev -open=false -connectors-mcp=false
```

In another:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
python controller.py
python controller.py round.json
```

The default input exercises all three flags. A custom input looks like:

```json
{"initial_balance": 1000, "adjustments": [
  {"department": "Sales", "amount": 50},
  {"department": "HR", "amount": -10, "obsolete": true}
]}
```

The controller generates a unique Flow ID, starts a Worker and round, waits up to five minutes, then reads the retained report Attribute and prints JSON. Expected fake failures appear in Worker logs. The five-minute controller wait is a demo limit, not a round deadline; increase it for real long-running checks. The open and save Steps have one-minute attempt timeouts and compute has 30 minutes; approval has 12 hours. SDK retries are independent per spreadsheet Step, and save retries reuse its already computed input.

For a real service integration, replace the fake functions with bounded asynchronous calls, use a worker configured for async handlers, and give external writes stable idempotency keys and recovery for uncertain results. The single-consumer invariant applies to this round only; concurrently running rounds that share one actual sheet would need cross-round coordination. Do not treat the in-Flow balance simulation as a shared spreadsheet service.
