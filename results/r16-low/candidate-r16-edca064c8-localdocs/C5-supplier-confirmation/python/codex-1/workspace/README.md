# Purchase order decisions

One Dex Flow owns each purchase order. Its reply window opens when the
controller places the order and lasts 48 hours. A durable Dex Timer wakes the
Flow when the deadline passes. Supplier actions and buyer cancellation share
a Dex Attribute lock with the deciding Step. The Flow checks the stored
deadline even if the Timer or Worker is delayed.

The Worker timestamps actions as it admits them under the lock. Supplier
replies admitted in the same UTC second count as simultaneous, and a
confirmation wins that tie. The Flow holds an initial decline until the end
of its receipt second to allow a tied confirmation. At the 48-hour boundary,
the deadline wins. A buyer cancel takes effect immediately if no eligible
supplier reply was already admitted.

The Flow records the immutable decision before making the fulfilment call.
It copies final decisions to a local SQLite archive before closure so
suppliers and buyers can read them after Dex retention expires. Confirmed
orders alone reach fulfilment. The returned reference is recorded in the
archive and Dex. A fulfilment failure leaves the order confirmed and is
reported as a failed Dex Step if retries are exhausted.

## Run locally

Use Python 3.11+ and a running Dex server. Set `DEX_SERVER_ADDRESS` if its gRPC
address differs from `127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the
provided service's base URL before starting the Worker.

```sh
python -m pip install .
purchase-orders worker
```

In another terminal, use the same working directory or point both processes
at the same persistent directory with `PURCHASE_ORDER_DATA_DIR`.

```sh
purchase-orders start PO-1001
purchase-orders status PO-1001
purchase-orders confirm PO-1001 --note "Ships Friday"
purchase-orders start PO-1002
purchase-orders decline PO-1002 --note "Out of stock"
purchase-orders start PO-1003
purchase-orders cancel PO-1003
purchase-orders status PO-1003
```

The commands print JSON. A reply reports whether it was admitted and the
current order state. A recorded decline can still be pending during the tie
interval. Read `status` for the final decision and fulfilment reference.
Purchase order numbers uniquely identify orders. Repeating `start` reads the
existing order and preserves its original deadline.

This is a trusted local controller. Its caller is responsible for deciding
who may submit supplier actions or buyer cancellation. Keep the SQLite file
on persistent storage shared by the controller and Worker.

The fulfilment request uses a stable `Idempotency-Key` and saves the receipt
before committing the Dex Step. A retry can reuse any receipt it already
saved. The supplied service contract does not specify idempotency, so a
lost response or a crash before the receipt is saved can cause a duplicate
handoff if the service ignores the key.
