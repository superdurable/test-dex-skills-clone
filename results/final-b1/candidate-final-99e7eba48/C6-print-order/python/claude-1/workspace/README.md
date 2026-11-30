# Photo print orders (Dex, Python, SDK 1.45.17)

- `photo_print/print_order_flow.py` — `PrintOrderFlow`: `ReceivePrintOrder` forks one `RenderPhoto` branch per photo (Join); `PackOrder` waits for all branches, writes the packing summary and completes.
- `photo_print/render_service.py` — fixed-result stand-in for the render service.
- `photo_print/controller.py` — `submit_order`, `get_order_state` (status `rendering`/`ready`/`failed` + packing summary), `wait_until_finished`.

Run: `dexcli dev`, then `.venv/bin/python -m photo_print.controller`.

Assumptions: photos are identified by their line position (a repeated photo ID is a separate photo); a photo still failing after 1 hour of retries fails the order (status `failed`, never `ready`); 1–200 photos validated in the first Step.
