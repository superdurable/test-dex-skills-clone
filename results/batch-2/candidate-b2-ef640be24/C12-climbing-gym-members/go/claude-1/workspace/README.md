# Climbing gym directory and check-in log (Dex, Go)

One `GymFlow` run per gym (`gym-<id>`): opened by `OpenGym`, closed by `CloseGym`. Members and check-ins live in that run only.

- **Members**: `AttributeMap` with one instance per canonical card number (trim/remove spaces, upper-case). Register/update RPCs lock and load only that instance, so different members never conflict. A same-member collision returns `ErrTryAgain`. Lookup is a Client attribute read of one instance.
- **Check-ins**: RPC validates and publishes to a Channel. One writer Step appends to the `current` chunk (100 entries), archives full chunks under a zero-padded first sequence, and loops. Pages are fixed sequence ranges (`before` token), newest first, so rereading a token returns the same entries; each read touches at most two chunks.
- Check-in time is supplied by the caller (no wall clock in the Flow). The controller uses a fixed clock. No external service is used.

Run: `dexcli dev` in one terminal, then `go run ./cmd/controller [-dex localhost:8801]`.
Check the graph: `dexcli visualize gym/flow.go --schema-version 2.0 --json --out <dir>` (valid, no diagnostics).
