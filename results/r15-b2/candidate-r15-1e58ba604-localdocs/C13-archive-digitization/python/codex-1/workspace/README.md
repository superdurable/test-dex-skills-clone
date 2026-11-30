# City archive digitization

Each collection has a durable Dex Flow with two independent sequential branches. A short admission Step marks the next box as in progress. A separate Step submits one HTTP request and commits its completed box count after a successful response. Between boxes, each branch waits on its own one-minute Dex Timer or a stop notification.

The stop RPC takes both branch admission locks. Each admission Step takes only its own lock, so one branch can admit a box while the other admits or processes its box. Once the RPC commits, no new box can be admitted. A box already committed as in progress is allowed to finish, including when a Worker must recover its submission. The RPC wakes both branches if they are between boxes. The Flow closes once both branches have reached their terminal states.

Dex holds the collection details, stop flag, and both progress records. The service reference is stable for each collection, service, and box, so a retry after a lost response or a restart retrieves the original result. An unrecoverable provider error or exhausted retries marks only that branch as failed. The other branch can finish or be stopped normally.

The services expose collection ID as their only customer-scoping field. This application uses the collection as the pacing scope. Box numbers start at 1. A digitization with zero boxes completes both branches immediately.

## Run the application

Use Python 3.11 or newer and a running Dex server. Install the released dependencies from this directory:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_SERVER_ADDRESS` to the server's gRPC host and port. The default is `localhost:8801`. Set `DEX_TEST_SERVICES_URL` to the provided service base URL before launching the Worker. Run the Worker in its own terminal:

```sh
.venv/bin/python controller.py worker
```

Once the Worker reports that it registered, use another terminal with the same Dex server address:

```sh
.venv/bin/python controller.py start C-17 200
.venv/bin/python controller.py status C-17
.venv/bin/python controller.py stop C-17
```

`start` returns the Dex run ID. Repeating the same start returns that run while it is retained. `stop` acknowledges the request before the in-progress work necessarily finishes. `status` reports each branch's count, phase, and early-stop flag, plus whether both branches are finished. It can read committed state while the Worker is down and after the run closes for as long as Dex retains the run. Restart the Worker against the same Dex server and keep the server's persistent state across restarts.

Validate the Flow definition with `dexcli visualize digitization.py --json --python .venv/bin/python --out -`.
