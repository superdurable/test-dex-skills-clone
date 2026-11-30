# Shelter Dex draft

This is an incomplete prototype, not ready to operate a shelter process. It uses Java 17 and the released `io.superdurable:dex-sdk:1.45.2` package. `mvn package` compiles the source. `dexcli visualize` renders the two source files into `definitions/`.

`AdoptionFlow` owns application state and starts `HomeVisitFlow` with an independent visit ID. `Controller` exposes starts, withdrawal, counselor decision, visit stop, and reads. `ShelterRuntime` registers both flows and starts a pull worker. The visit-service function currently always returns `pass`.

Known gaps that must be resolved before use:

* Withdrawal and visit start/stop are separate operations. The prototype does not establish that an accepted withdrawal prevents the visit service from dispatching a visitor, nor does it reconcile uncertain stop outcomes. The `stopped-visit` field records only a stop call that returned successfully; it does not yet provide a reliable audit of the final visit state.
* The counselor RPC accepts a decision before a visit has passed. It needs a state-checked, serialized admission rule. Simultaneous withdrawal and decisions, including the timer and visit-result races, require real-server acceptance tests and a documented linearization rule. The pending-channel completion check is not enough evidence that all cases meet the requested precedence.
* The visit's notification to the application occurs before its own Step commit; retries, an already-closed application, and timeout need explicit reconciliation. The 21-day start timeout terminates the visit, but its timeout does not reliably notify the application. A separately started partner visit also needs a verified retry/recovery interface.
* Flow IDs and request IDs need validation and duplicate-input conflict handling. Startup and shutdown need production-grade failure handling.
* No end-to-end run was completed. The source analyzer and compilation do not establish runtime behavior.

A local development stack can be started with `dexcli dev --flow-rendering-dir definitions`. Run `shelter.ShelterRuntime` with the printed server address and keep its standard input open. An embedding Java program can use its `controller` field. This draft has no UI and no external service integration.
