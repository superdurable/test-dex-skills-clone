# Ambulance dispatch

Each incident number owns one Dex Flow. The dispatcher starts it with the caller's free-text address and can read the committed state at any point. The process runs automatically after start.

## Process

1. Dex runs the three geocoders in parallel, with up to three attempts per provider. The first successful result committed to Dex supplies the location. The same decision saves it and cancels outstanding lookups. If every provider exhausts its attempts, the incident fails with a visible reason.
2. The directory supplies five distinct stations. Dex requests a crew from each in parallel. The first two successful offers committed to Dex become the selected crews, regardless of their arrival estimates. Dex saves both selections, cancels the remaining requests, and starts both dispatch Steps in the same decision. Cancellation interrupts the async HTTP request and closes its connection.
3. Each dispatch Step uses a stable reference derived from the incident number and crew ID, including after timeouts and worker recovery. It saves its confirmation independently. If retries run out, the result remains unconfirmed and the incident shows that it needs attention. It may already have been dispatched. The other crew's dispatch continues independently.

The controller assumes incident numbers uniquely identify incidents for this center, and each station offers its own distinct crew. Repeating a start with the same input returns the existing retained run. The address is passed through as supplied. When replies are very close together, Dex's durable commit order determines which count. Dex stores the location and provider, the selected crews and arrival estimates, and the confirmed dispatch numbers. There are no dispatcher approvals or other manual actions after start.

## Run

Requires Python 3.11 or newer, a Dex Server, and the services in [SERVICES.md](SERVICES.md).

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export DEX_SERVER_ADDRESS=127.0.0.1:8801
```

Set `DEX_SERVER_ADDRESS` to your Dex gRPC address and supply `DEX_TEST_SERVICES_URL` to the worker. Run the worker in a dedicated terminal and record its PID.

For a separate local Dex Server, choose free ports and a fresh state directory. For example, if both ports are free, run this in a dedicated terminal and set `DEX_SERVER_ADDRESS=127.0.0.1:18801` for the worker and controller.

```sh
echo "Dex CLI PID $$"
exec dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.dex-cache/local-server" --open=false --connectors-mcp=false
```

```sh
echo "Worker PID $$"
exec .venv/bin/python controller.py worker
```

In another terminal with the same Dex address, use the controller. It returns JSON for each operation.

```sh
.venv/bin/python controller.py start INC-42 "12 Harbor Street"
.venv/bin/python controller.py state INC-42
.venv/bin/python controller.py wait INC-42 --timeout 900
```

`wait` exits with status 2 if the incident is still running at the deadline, or status 1 if the Flow failed. State remains readable while Dex retains the run. `dispatched_crews` contains confirmed dispatches, and `unconfirmed_crews` contains selected crews whose dispatch retries ran out.

Validate the Dex graph with `dexcli visualize incident_dispatch.py --json --out -`.
