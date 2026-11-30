# Regional budget revision

A Dex Flow represents one quarterly round. It fans out approval checks
as independent Steps. Each check publishes its decision to a durable queue
as soon as it finishes. One consumer takes a decision at a time and, for a
passed check, runs the open, compute, and save Steps in sequence. The consumer
takes its next decision only after recording the preceding outcome. Each
provider Step has its own two-attempt retry policy and failure route.
A compute response marked obsolete records a withdrawal and skips save.

Dex owns the round's progress and final report. The spreadsheet service owns
the sheet. Finance starts a round and reads its progress or report through a
local TypeScript controller. Approval decisions come from the approval service.

## Run locally

Use Node.js 22 or 24, the released `@superdurable/dex` 1.45.16 SDK
pinned in the lockfile, and a compatible `dexcli`. The development stack
was verified with Dex protocol 7.

```sh
npm ci
npm run check
```

If you already have a Dex Server, point the worker and controller at it.
To start your own local Dex Server, choose two free ports and a dedicated state
directory. For example, if ports 8911 and 8912 are free:

```sh
dexcli dev --dex-port 8911 --web-port 8912 --zd-data-dir "$PWD/.dex/local-state" \
  --zd-config "$PWD/dex-dev.yaml" --open=false --connectors-mcp=false
```

In the worker's terminal, set `DEX_FLOW_SERVICE_ADDRESS` to the gRPC
address from Dex and set `DEX_TEST_SERVICES_URL` to the provided services'
base URL. Then run `npm run worker`. The controller uses the same
`DEX_FLOW_SERVICE_ADDRESS` and can run in a separate terminal. The worker
and controller default to `127.0.0.1:8801` when that variable is unset.

## Finance commands

Save the adjustments to a JSON file such as `adjustments.json`.

```json
{
  "adjustments": [
    { "department": "Marketing", "amount_usd": 1200 },
    { "department": "Operations", "amount_usd": -350 }
  ]
}
```

```sh
npm run --silent controller -- start 2026-Q4 adjustments.json
npm run --silent controller -- status 2026-Q4
npm run --silent controller -- report 2026-Q4 60
```

`start` returns the Flow ID and Run ID. Repeating the same round ID with
the same input returns that run while Dex retains it. Using different
adjustments with an existing round ID returns a conflict. `status` shows
committed progress. A pending department is either awaiting approval or
waiting for its turn to apply. `report` waits up to the supplied number
of seconds (30 by default, at most 60 per call). It returns JSON with
every department's outcome, UTC application timestamps, and the failed
stage when applicable. A department whose approval fails has null
application timestamps. An empty round returns an empty report. Finance
can redirect the report command to a file for retention beyond the Dex
Server's closed-run retention window.

## Operating assumptions

- Finance uses a distinct round ID for each quarter and starts the next
  round after the preceding round finishes. The serial spreadsheet path
  belongs to one round. Run the controller from a trusted operator host.
- Each department appears once. A round accepts up to 999 departments
  within Dex's default 1,000 active-Step limit. Size Worker and Server
  capacity for one slot per department plus one spreadsheet slot. The
  supplied local configuration raises the per-Worker cap to 1,000.
- Approval comes from the service, so starting a round is the sole
  human-triggered mutation. A successful approval response must say
  `passed`. Call failures or unexpected approval results use the
  two-attempt approval policy.
- The spreadsheet service owns its drafts and exposes no discard or
  reconciliation endpoint. The worker sends a stable `Idempotency-Key`
  for each department and stage. The service contract does not confirm
  key deduplication, so an interrupted response after a successful write
  can leave its effect uncertain. Documented 503 responses leave the
  sheet unchanged and are safe to retry.
