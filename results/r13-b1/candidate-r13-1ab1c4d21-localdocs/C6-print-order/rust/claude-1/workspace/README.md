# Print orders on Dex (Rust)
Flow `PrintOrderFlow` (src/flow.rs); Flow ID = order number. Controller in src/main.rs:
`print-orders worker | start <order.json> | status <order> | wait <order> [secs]`.
Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL.
