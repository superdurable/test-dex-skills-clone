# Photo print shop (Dex, Python)
- `photo_shop/flow.py` – `PrintOrderFlow`: fan-out one `RenderPhoto` Step per photo (each retries alone, up to 1h), `PackOrder` joins all results, writes `packing-summary`, sets `order-status` to `ready`, completes with the summary.
- `photo_shop/controller.py` – `worker`, `submit ORDER.json`, `status ORDER_NUMBER`. Env: `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`.
- Install: `uv sync`. Order JSON: `{"order_number": "...", "photos": [{"photo_id","print_size","paper_type"}]}`.
