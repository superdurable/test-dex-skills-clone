# Visa application process (Dex, Python)

- `flow.py` – `VisaApplicationFlow` (submit → security check → pickup slot; 14-day Flow timeout handler).
- `services.py` – stubbed portal and notifier returning fixed results.
- `controller.py` – start, `choose_pickup_slot`, `get_state`, `watch_check_status`; `python controller.py` runs a demo against `dexcli dev` (port 8801).
- Check: `dexcli visualize flow.py --schema-version 2.0 --json --out /tmp/vz`.

Assumptions: "check overdue", "refused" and "submission failed" end the application (no withdrawal, since the 14-day expiry only applies while it is still going); a pickup slot is any non-empty string, accepted once and only after approval; the portal is polled every 60s inside one long Step that returns on each status change (attribute + Stream write); the 3-day deadline is a durable Timer in a parallel Step; a small race exists if the check finishes at the exact moment the deadline fires.
