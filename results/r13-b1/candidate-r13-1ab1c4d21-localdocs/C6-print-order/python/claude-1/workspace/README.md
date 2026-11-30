# Print shop order process (Dex, Python)
- `printshop/flow.py`: `PrintOrderFlow`. One parallel `RenderPhoto` Step per photo (own retries, up to 1 hour,
  then `RenderFailed` reports a failed result), a Join, and `PackOrder` which builds the packing summary.
- `printshop/controller.py`: `PrintShop` (Worker + Client): `start_order`, `get_order` (status `rendering|ready|failed`
  + packing summary), `wait_until_done`. `python -m printshop.controller ORD-1` runs a demo.
- Run: `dexcli dev`, set `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`; `pip install dex-python-sdk httpx`.
Assumptions: Flow ID is `order-<order number>`; if a photo still fails after an hour the order is never "ready":
status becomes `failed` (Flow fails) once all other photos finish, and no packing summary is produced.
