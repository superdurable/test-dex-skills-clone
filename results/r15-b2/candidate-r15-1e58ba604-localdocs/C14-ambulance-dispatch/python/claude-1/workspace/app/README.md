# Incident dispatch (Dex, Python)

Files: `incident_flow.py` (the Flow), `controller.py` (worker / report / state / wait).

    dexcli dev -dex-port 38801 -web-port 38802 -zd-data-dir .dev/state     # own server, any free ports
    export DEX_SERVER_ADDRESS=127.0.0.1:38801     # DEX_TEST_SERVICES_URL must be set
    uv run python controller.py worker &
    uv run python controller.py report 1234 "12 Harbor Street"
    uv run python controller.py wait 1234         # prints status, location, provider, dispatched crews
    uv run python controller.py state 1234

Flow ID is `incident-<number>`; reporting the same incident again attaches to the running one.
