# Purchase order Dex prototype

This is an **incomplete prototype**, not a correct implementation of the requested race. It uses the released Java Dex SDK 1.45.2. `PurchaseOrderController` offers start, confirm, decline, cancel and read operations; `DexRuntime` creates a shared client and worker. Construct it with a Dex server address and a writable cache directory, then call its controller. Start requests need a stable order ID and request ID. The fixed service functions do not contact external services. Outcome state remains readable after completion until the server purges the run. An empty read means no outcome has been committed yet.

The prototype is intentionally not ready for production:

* Dex `AnyOf` selects among simultaneously ready conditions in canonical order, with timers ahead of channels and channels in declaration order. If events become ready before the wait is registered, this does not establish which actually arrived first. Thus a later confirmation can beat an earlier decline, and a deadline can beat an earlier answer. Confirmation takes priority when both answer channels are ready, but that is not sufficient to guarantee the specified tie rule without compromising first-arrival ordering.
* The 48-hour timer starts when Dex registers the wait, not necessarily when the order is placed. Worker unavailability or scheduling delay can extend it.
* Buyer cancellation is enqueued, so it is not a synchronous cancellation, and it shares the ordering limitation above.
* The controller does not translate late-action, lock, availability or missing-order errors, and does not enforce actor authorization or validate notes. It returns after an action is enqueued, not after the outcome is decided.
* No real-server integration test has been run. A correct solution requires an authoritative, durable ordering/admission design for answers, buyer cancellation and deadline, including a precise definition of simultaneous arrivals; it must be tested against a real Dex Server before use.

Build with `mvn compile`. Use the SDK's matching Dex Server compatibility matrix when selecting a server. The code is kept as a starting point for that work, not as a claim that the business requirements are met.
