# Ambulance dispatch

A TypeScript Dex application with one incident Flow and a command-line controller. The only dispatcher action specified is starting an incident. The controller starts it, waits for the outcome, and reads its durable state. There is no UI and no real service call.

## Run

Use Node 22 or 24, npm, and `dexcli`. Install dependencies with `npm ci`. Start a local server in a separate terminal:

```sh
dexcli dev -open=false -connectors-mcp=false -flow-rendering-dir ./definitions
```

Use the server address printed by `dexcli dev` (it may choose a different port):

```sh
npm run check
DEX_SERVER_ADDRESS=127.0.0.1:8801 npm start -- INC-123 '123 Main Street'
```

The controller prints the Flow and run IDs and then the status and state. It waits at most 15 minutes; if that wait expires the Flow remains active, and rerunning the same command attaches to the same run. Use the same incident number and address to retry a start. A different address for an existing incident is a conflict. State remains readable through `client.getAttributes(flowId, incidentState)` after completion, for as long as Dex retains the run. Dex Web is the management surface; the controller is a local demonstration and is not an authenticated multiuser service.

## Process and assumptions

- Incident numbers uniquely identify incidents. The Flow ID encodes the incident number, start request ID hashes the complete input, and ID reuse is disallowed. Retention must cover the period during which an incident number cannot be reused.
- The first successfully committed geocoding result wins. Each provider has three bounded attempts; an exhausted provider reports failure without stopping the others. If all fail, the incident fails visibly. Requests receive the Dex cancellation signal after a winner is selected.
- A fixed station directory is ranked by great-circle distance. Each of the five closest stations starts one request. A Dex join consumes the first two committed station answers, stores the selection, and cancels the other station Steps before proceeding to dispatch. Late canceled results cannot commit. Rostering is assumed eventually responsive; an exhausted station Step currently requires operator intervention, and if fewer than two station Steps can complete the Flow cannot reach quorum.
- The selected crew list is stored before dispatch. Each dispatch uses the stable reference `JSON.stringify([flowId, station])`, so retrying either call after an ambiguous timeout uses the same reference. Both crews are marked dispatched only after both calls succeed. If retries exhaust, the state says `dispatch outcome unknown` and includes the selected crews for reconciliation; it does not claim that either failed to dispatch.
- The provided functions return fixed results, use short illustrative delays, and close their simulated open request when aborted. The dispatch stub's deduplication map is process-local and models a service that durably deduplicates references; it is not itself durable across restarts. A real dispatch service must persist deduplication independently and bind each reference to the same crew. A real geocoder or rostering integration must promptly propagate cancellation to the remote request/withdrawal and provide any necessary idempotent recovery on worker loss; canceling a Dex Step alone cannot guarantee a remote service has stopped billing or released a crew. The fixed-result implementation is a demonstration, not an emergency dispatch deployment.
- Dex owns state. Provider and station operations are cancellable parallel Steps. Their method and retry budgets are explicit; dispatch has a separate recovery boundary. There are no user actions after start, no external store, connectors, credentials, or subflows. Changes to persisted Flow and Step names need a compatibility plan for open runs.

`npm run check` compiles the application and renders its FDG 2.0 definition. The fixed functions intentionally stand in for all external systems, so a local run does not establish the behavior of real providers.
