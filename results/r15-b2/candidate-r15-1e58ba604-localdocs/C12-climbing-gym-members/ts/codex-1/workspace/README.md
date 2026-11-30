# Climbing gym directory and check-ins

One `ClimbingGym` Dex Flow owns both collections for one gym enrollment. The controller opens it with the enrollment ID and completes it when the gym leaves. Dex retains a completed run under its retention policy. The controller serves directory and log reads only while the gym is open. A returning gym uses a new enrollment ID. Enrollment IDs use 1–100 ASCII letters, digits, hyphens or underscores.

- **Members.** A normalized card number selects one AttributeMap instance. Registration and updates load and lock only that instance. Updates use a patch and a revision from the last lookup. A stale revision or lock conflict tells staff to refresh and retry.
- **Check-ins.** A locked append RPC assigns the timestamp and sequence and commits the entry and log head together. It fills a 100-entry chunk and archives the chunk when full. The controller retries lock conflicts for appends. Use the same request ID to retry an uncertain write within Dex's request-ID retention window.
- **Pages.** A cursor fixes the sequence at the top of a page. Each read selects at most two archived chunks and the current chunk in a single snapshot. The current chunk can grow or roll over without changing an issued page cursor.

## Run locally

Requires Node.js 24 and `dexcli` with a compatible Dex Server. The application uses the released `@superdurable/dex` 1.45.16 package.

```sh
npm ci
npm run build
npm run graph
```

Pick two free local ports. This example uses 18801 and 18802. Start a development server in a separate terminal with its own directory.

```sh
mkdir -p .local/tmp
TMPDIR="$PWD/.local/tmp" dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.local/server-state" --zd-config "$PWD/dex-server.yaml" \
  --server-log-folder "$PWD/.local/server-logs" \
  --connector-config-dir "$PWD/.local/connectors" --connectors-mcp=false --open=false
```

Run the controller demonstration in another terminal.

```sh
DEX_ADDRESS=127.0.0.1:18801 npm run demo
```

The demo opens two enrollments, exercises all controller operations and both kinds of concurrent updates, checks page replay after rollover, and closes both enrollments. `src/controller.ts` exports `startGymController`. It starts a Worker and gives callers a `GymController` with `joinChain`, `gymStatus`, `registerMember`, `findMember`, `updateMember`, `addCheckIn`, `readCheckIns`, and `leaveChain`. Its `close()` shuts down the local Worker and Client. Use `leaveChain` to close a gym in Dex.

## Operating assumptions

- Card numbers are 1–64 ASCII letters, digits or hyphens after removing whitespace and folding case. Tier names are gym-defined text. Waiver dates use `YYYY-MM-DD`. Card numbers are the record identity. Use the revision from a fresh lookup for a new update attempt.
- The gym records any valid card number presented at check-in, including one that has yet to be registered. The append RPC records UTC time. It uses the last stored time if the Worker clock moves backward and uses sequence to order ties.
- A fresh log read starts at the current head. Save its returned `cursor` to replay that page, or pass `nextCursor` to go back another page. A final page can contain fewer than 100 entries.
- Use a stable, unique request ID when retrying an uncertain mutation with the same input. Dex retains the most recent 1,000 committed request IDs per run by default.
- The default 64 MiB Dex Flow budget is too small for the requested history. Apply the supplied 1.5 GiB budget before opening enrollments. At five million check-ins, 64-character card numbers take about 420 MB of row JSON. A maximum-size directory adds space for 300,000 member values and keys. The budget covers the modeled volume with headroom. Actual usage depends on input lengths and Dex bookkeeping. Verification exercises bounded reads and rollover on real Dex, using 201 check-ins.
