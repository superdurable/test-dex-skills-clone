# Gym directory and check-in log (Dex, Python)

- `gymapp/flow.py` – `GymFlow`, one Flow per gym (Flow ID `gym-<id>`), SDK `dex-python-sdk==1.45.18`.
- `gymapp/controller.py` – `GymController`: starts Worker+Client, and exposes open_gym, close_gym,
  register_member, update_member, get_member, check_in, get_log_page.
- `python -m gymapp [server_address]` demo; `python tests/smoke.py <server_address>` concurrency/paging check.
- Install: `pip install -e .`; needs a Dex Server (`dexcli dev`).

Design
- Members: AttributeMap, one instance per normalized card (whitespace removed, upper-cased). RPCs lock and load only that instance;
  reads use the Client attribute read of one instance. Different members never contend; same-member updates serialize.
  Lock conflicts are retried with backoff (same request ID), then `BusyError` ("try again").
- Log: sequence counter + mutable tail chunk (`current`) + immutable 100-entry archived chunks. Pages are cursor based
  (`next_cursor` = entries strictly older), so re-reading a cursor returns identical entries. Reads load at most 2-3 chunks.
- Closing a gym completes its Flow, closing directory and log together.

Assumptions: check-ins are not rejected for unregistered cards; check-in time is Server-side UTC at append;
register of an existing card returns `exists`; update changes only supplied fields; tiers are basic/standard/premium;
waiver date is `YYYY-MM-DD`. A closed gym's Flow ID cannot be reopened (default ID reuse policy).
Not covered: authentication/TLS, history-window limits (the log lives in Attributes, not history).
