# Warehouse transfer

Python 3.11+ and a compatible Dex server are required. Install with `python -m pip install -r requirements.txt`, then run `dexcli dev` in a terminal. In another terminal run `python controller.py serve` and leave it running as the worker. In another terminal:

```
python controller.py start transfer-123 SKU-1 north south 10 --note 'restock'
python controller.py state transfer-123
```

Starting a transfer is the only user action; `state` reads retained Dex attributes. Use a globally unique transfer ID, and retry a start only with the same ID and identical input. A successful start acknowledges acceptance, not completion. The process exposes `in progress`, `completed`, `refused`, and `failed`; `detail` distinguishes a complete reversal from a reversal that exhausted its retry period. A worker must be running for progress.

Each of the four stages has an hour-long Dex retry budget. The rollback has one shared one-day retry budget. All operations use stable, distinct references per transfer and stage, including reversals. On an ambiguous failure, rollback replays the failed operation with its original reference before reversing it and all preceding operations in reverse order. It can therefore finish an operation that had never actually succeeded, solely to undo it. The warehouse must return a successful repeat for an already-applied reference, serialize/deduplicate concurrent requests with the same reference, retain references throughout recovery, and provide the corresponding inverse operations. `warehouse_operation` and `available_units` are fixed-result stubs, not a real warehouse implementation; they make no actual stock or ledger changes.

There are limits to the guarantee available from the specified interface. A read of stock followed by a later debit cannot prevent concurrent transfers or other stock changes from spending the same units. A production warehouse must provide an atomic reservation or conditional debit coordinated with the initial check. Also, an unavailable warehouse may remain unavailable beyond the one-day recovery budget; in that case restoration cannot be guaranteed. The state reports `failed` with `Reversal incomplete; manual reconciliation required`, rather than claiming restoration. A definitive rejection of an ambiguous forward operation needs a provider-specific outcome lookup or conditional reversal; a generic timeout and reference alone do not provide that outcome. These integrations and their concurrency semantics must be implemented before real use.
