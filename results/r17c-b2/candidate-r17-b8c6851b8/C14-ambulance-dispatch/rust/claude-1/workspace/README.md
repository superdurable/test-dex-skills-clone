# Ambulance dispatch on Dex (Rust)

Flow `IncidentFlow` (Flow ID = incident number): races three geocoders (first answer wins, others'
requests are closed; a provider that exhausts its retries is given up on, all three gone fails the incident),
asks the 5 nearest stations for crews, dispatches the first two answers and cancels (closes) the other requests,
dispatching with reference `<incident>:<crew_id>` so repeats / 504 retries never dispatch twice.

Run: `DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=host:port cargo run -- worker` then
`dispatch start <incident> "<address>"` and `dispatch state <incident>` (location + provider, crew answers, dispatched crews).
`dispatch run <incident> "<address>"` does worker+start+wait+state. Controller code: `src/controller.rs`.

Assumptions: no cancel/other user actions were specified, so the only actions are start and read; incident number is the
Flow ID and starting twice is idempotent; Flow timeout 3h (Fail); station crew requests that fail 4 times are given up on;
a crew whose dispatch cannot complete in 30 min fails the incident, with the state recorded.
