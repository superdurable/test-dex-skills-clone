# Shelter adoption

An adoption application has a durable Dex flow keyed by application number.
Its home visit is a separate flow keyed by visit number. Applications assign
`adoption-<application number>` and claim one specific visit run. A partner's
existing run is eligible only if its application number, applicant, and animal
all match. Staff can retry a visit under the same number. An application keeps
following the run it claimed.

The application records the visit claim before releasing a newly created visit
to book. Withdrawal commits immediately, interrupts reconciliation or the
counselor wait, and stops the claimed visit through its own RPC. If a start
is already in flight, the application resolves the claim before closing.
Application state shows the stop in progress and records the visit number once
the stop finishes. A visit already done at the provider keeps its result.

A counselor can submit a decision once the visit has passed. Decisions and
terminal visit results have a two-second durable arbitration window. A
withdrawal accepted before the window closes wins. A withdrawal after the
terminal decision commits is ignored. A failed, stopped, timed-out, or
unavailable visit without a pass declines the application.

The visit flow owns provider booking and cancellation. Its booking reference is
stable for a run and changes on retry. The 21-day Dex timeout initiates provider
cleanup and records the result. External calls run outside the decision locks
and retry through Dex. A booked visit is only reported stopped after the
provider confirms cancellation.

## Run the worker and controller

Use Python 3.11 or newer and a running Dex server. These commands install
the released dependencies and check both flow definitions.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
sh check.sh
```

Set `DEX_SERVER_ADDRESS` to your Dex gRPC address. The default is
`127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the provided visit service
base URL in the worker's environment. Keep the worker running in its own terminal.

```sh
.venv/bin/python controller.py worker
```

Run controller commands in a second terminal with the same Dex address.
Commands print JSON. The counselor command acknowledges a submitted decision
with `decision_pending`. Read the application to see the committed outcome.

```sh
.venv/bin/python controller.py start-application A-123 "Alex Rivera" "Pepper"
.venv/bin/python controller.py application-state A-123
.venv/bin/python controller.py decide A-123 approve   # or decline
.venv/bin/python controller.py withdraw A-123
```

The visit team and partner shelters can use these commands independently of any application.

```sh
.venv/bin/python controller.py start-visit V-456 --applicant "Alex Rivera" --animal "Pepper"
.venv/bin/python controller.py visit-state V-456
.venv/bin/python controller.py stop-visit V-456
.venv/bin/python controller.py retry-visit V-456 --request-id V-456-retry-1
```

Run a retry after the preceding run closes. Reuse the same `--request-id` to
resend that retry. For a partner visit associated with an adoption, provide
`--application-number` and use the assigned visit number with the same
applicant and animal as the application. Call `stop-visit` for a business
stop so the visit flow cancels the provider booking.

At the 21-day deadline, a running worker carries out the final provider call.
The state can show `stopping` during that call. Use `application-state` to
see `visit_stop_pending` and the eventual `stopped_visit_number` after a
withdrawal. An already finished pass or fail stays visible.
