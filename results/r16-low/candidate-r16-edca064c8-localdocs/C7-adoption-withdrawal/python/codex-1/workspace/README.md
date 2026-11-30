# Shelter adoptions

## Workflow model

An adoption application owns the request, its decision, and the exact home visit run it claims. A home visit is a separate top-level Dex Flow keyed by visit number. Staff and partner shelters can start, inspect, stop, and retry it independently. An application uses visit number `adoption-<application number>`. If that number already exists, the application claims it only when the visit's application number, applicant, and animal all match.

The application starts or claims its visit, reconciles its status on a durable timer, and opens counselor review after a pass. A failed visit declines the application. For a concurrent withdrawal and decision, the cutoff is the commit that finalizes the outcome after a one-second durable arbitration window. Withdrawal committed before that cutoff wins. The counselor command acknowledges receipt. Read the application for the final decision.

Withdrawal is recorded immediately as `withdrawing`. Dex then stops the claimed visit if it is still open and waits for the stop to finish before recording `withdrawn` and the stopped visit number. An application whose visit has already finished can still be withdrawn before the counselor decision. A visit that stops, times out, or closes without a pass or fail is treated as an unsuccessful visit and declines the application.

The visit's 21-day Dex timeout starts at run creation. At expiration the visit runs cleanup and closes as `timed_out` if still scheduled. Cleanup takes a worker and a responsive service. A visit that has already passed or failed keeps that outcome. Each Dex visit run has a stable booking reference. A retry explicitly opens a new run of the same number after the previous run closes.

The CLI is the trusted boundary. The shelter supplies access control for staff, partner shelters, and applicants. Dex keeps the process state and the visit service owns booking and dispatch.

## Run locally

Install in a Python 3.11+ environment with `python -m pip install .`. Set
`DEX_TEST_SERVICES_URL` to the provided base URL and `DEX_SERVER_ADDRESS` to
your Dex gRPC address (default `127.0.0.1:8801`). Set `DEX_BLOB_CACHE_DIR` if
you want a different cache location.

Start `shelter-adoption worker` in its own terminal. All other commands emit
JSON. You can also run them with `python -m shelter_adoption`.

```sh
shelter-adoption start-application A123 "Taylor Smith" "Marble"
shelter-adoption application-status A123
shelter-adoption approve A123       # once awaiting_counselor
shelter-adoption decline A123       # counselor alternative
shelter-adoption withdraw A123      # before a final decision

shelter-adoption start-visit V456 --applicant "Jordan Park" --animal "Pepper"
shelter-adoption visit-status V456
shelter-adoption stop-visit V456
shelter-adoption retry-visit V456 --request-id retry-V456-1
```

Use a fresh request ID for each deliberate retry, and reuse it if you resend
that retry while its run remains the latest. Stop visits through `stop-visit`
so the owning Flow performs the provider cancellation. The normal Dex
retention policy governs how long completed applications remain readable.

The visit and application poll frequently for the first minute, then every
30 seconds for the rest of the first hour and about every five minutes after
that. Withdrawal and staff stop use RPCs and take effect independently of
the polling schedule.
