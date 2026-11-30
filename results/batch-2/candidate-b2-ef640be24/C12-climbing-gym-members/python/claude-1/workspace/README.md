# Gym directory and check-in log (Dex, Python)

- `gymdex/gym_flow.py` – `GymFlow`: one Flow run per gym (opened on join, completed on leave).
  - Members: AttributeMap, one instance per canonical card number (trim/remove spaces, upper-case).
    Lookup reads one instance; writes lock+load one instance. Different members never contend;
    same-member concurrent writers get `RpcLockConflictError`, retried briefly, then `MemberBusyError`.
  - Check-ins: desks publish to a Channel; one Step assigns sequence numbers and appends to a
    chunked AttributeMap (`current` + immutable 100-entry archives). Pages are newest first, 100 per page,
    keyed by a sequence boundary token, so re-reading a token returns the same entries.
  - Check-in time is supplied by the desk; the Flow reads no wall clock.
- `gymdex/desk.py` – client boundary (`GymDesk`).
- `gymdex/controller.py` – starts Worker+Client and exercises every action.

Run: `dexcli dev` then `uv run python -m gymdex.controller`.
