# City archive digitization

One Dex run digitizes one collection of 1–2,000 numbered boxes. OCR and color correction each have their own sequential track in the run. A Dex Timer spaces boxes on each track, and a join closes the run after both tracks reach a terminal outcome.

The stop RPC and box admission share a short lock. Admission commits the box as in progress before handing it to the service Step. A stop wakes either track that is waiting for its cooldown. Already admitted boxes finish, and their results commit before the track checks for stop again. A track that finishes its last box reports completion even if a stop was requested.

The provider reference is stable for each service, collection ID, and box number. If Dex misses a response or restarts before the progress commit, the retry uses the same reference. A collection ID identifies an immutable set of scanned boxes. A fresh digitization for changed scans needs a new collection ID.

The archive is one provider customer. Dex admits one active digitization at a time. For subsequent runs, both tracks begin with a one-minute cooldown to preserve the provider pause across collections, including when controllers issue concurrent starts. For consecutive boxes within a run, the minute starts after the previous result commits. An exhausted request finishes its track as failed after allowing an uncertain provider request to settle.

## Run locally

Use Node.js 24 or later, Dex Server, and the supplied services from [SERVICES.md](SERVICES.md). The application was verified with dexcli 1.48.1 and Dex Server 0.1.37.

```sh
npm ci
npm run build
```

Use an existing Dex Server or start your own development instance on free ports with a persistent state directory. For example:

```sh
dexcli dev --dex-port 28891 --web-port 28892 --zd-data-dir .dex-local/server --connectors-mcp=false --open=false
```

In the worker shell, set `DEX_TEST_SERVICES_URL` to the supplied services base URL. Set `DEX_SERVER_ADDRESS` in both the worker and the controller shells if the Dex Server is off the default address, `127.0.0.1:8801`.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:28891
npm run worker
```

For the optional Flow definition, run `npm run graph` and set `DEX_FLOW_DEFINITION=.dex-local/definitions/digitization.json` before starting the worker.

## Controller

Run the commands from the project directory after the worker reports ready.

```sh
npm run archive -- start C-17 20
npm run archive -- status RUN_ID
npm run archive -- stop RUN_ID
```

Start returns a JSON object with the Flow ID and run ID. Repeating the same start arguments while that run is latest returns that run ID. Supply a distinct third argument as a start key to intentionally start another digitization with the same collection ID and box count. A different digitization can start once the current one closes.

Status takes an optional run ID and defaults to the latest run. Each track reports `boxesDone`, `phase`, and `stoppedEarly`. A processing track also reports its admitted box number. Status uses committed Dex state and is available for retained runs after the worker goes offline.

Stop requires the exact run ID returned by start. It returns when the request commits. Read status to see when both tracks have finished, or their final status if the run had already ended. A stopped digitization has Dex status `completed` and at least one track with `stoppedEarly: true` unless both tracks finished every box.
