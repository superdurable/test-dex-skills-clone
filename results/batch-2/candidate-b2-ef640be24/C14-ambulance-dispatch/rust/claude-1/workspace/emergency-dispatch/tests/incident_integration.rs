//! Needs a Dex Server: `dexcli dev`, then
//! `DEX_SERVER_ADDRESS=127.0.0.1:8803 cargo test -- --ignored`.

use std::sync::Arc;
use std::time::Duration;

use dex_sdk::FlowStatus;
use emergency_dispatch::controller::IncidentController;
use emergency_dispatch::runtime::DexRuntime;
use emergency_dispatch::services::{FakeDispatchService, FakeGeocoding, FakeRoster, Services};

#[test]
#[ignore = "requires dexcli dev"]
fn two_nearest_crews_are_dispatched_once_and_the_rest_released() {
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let geocoding = Arc::new(FakeGeocoding::default());
    let roster = Arc::new(FakeRoster::default());
    let dispatch = Arc::new(FakeDispatchService::default());
    let services = Services {
        geocoding: geocoding.clone(),
        roster: roster.clone(),
        dispatch: dispatch.clone(),
    };
    let cache = tempfile::tempdir().expect("cache dir");
    let runtime = DexRuntime::start(&server, cache.path().to_path_buf(), services.clone())
        .expect("runtime");
    let controller = IncidentController::new(Arc::clone(&runtime.client), services);

    let number = format!("T-{}", std::process::id());
    let first = controller.report_incident(&number, "1 Example Street").expect("start");
    let again = controller.report_incident(&number, "1 Example Street").expect("repeat start");
    assert_eq!(first, again, "a repeated report must not start a second run");

    let status = controller
        .wait_until_closed(&number, Duration::from_secs(90))
        .expect("incident closes");
    assert_eq!(status, FlowStatus::Completed);

    let view = controller.read_incident(&number).expect("read").expect("exists");
    assert_eq!(view.status, "dispatched");
    assert_eq!(view.location_provider.as_deref(), Some("charlie"));
    let stations: Vec<_> = view.dispatched_crews.iter().map(|c| c.station_id.as_str()).collect();
    assert_eq!(stations, ["ST-1", "ST-2"]);

    assert!(geocoding.open_requests().is_empty(), "no geocoding request may stay open");
    assert_eq!(dispatch.dispatched().len(), 2, "each crew dispatched exactly once");
    assert_eq!(roster.held_stations(), ["ST-1", "ST-2"], "other stations released");
    runtime.stop();
}
