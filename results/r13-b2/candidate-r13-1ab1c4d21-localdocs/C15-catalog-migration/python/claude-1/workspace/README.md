# Catalog migration (Dex, Python)
Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`
Run: `dexcli dev` (note Dex port) -> `DEX_SERVER_ADDRESS=localhost:<port> DEX_TEST_SERVICES_URL=... python worker.py`
Controller: `python controller.py start|status|wait <migration_number> [branch|timeout]`
