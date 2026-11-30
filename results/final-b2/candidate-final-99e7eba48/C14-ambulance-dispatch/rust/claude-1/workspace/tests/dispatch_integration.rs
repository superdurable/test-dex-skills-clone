//! Runs against a real Dex Server (`dexcli dev`); external services are fixed stand-ins.
//! Run with: ./run-integration-tests.sh

use std::sync::{Arc, Mutex};
use std::time::Duration;

use dex_sdk::FlowStatus;
use emergency_dispatch::controller::{Controller, ControllerError, DEFAULT_SERVER_ADDRESS};
use emergency_dispatch::domain::*;
use emergency_dispatch::services::*;

fn server() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| DEFAULT_SERVER_ADDRESS.to_string())
}

fn unique(prefix: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{prefix}-{}-{nanos}", std::process::id())
}

struct Fakes {
    atlas: Arc<FixedGeocoder>,
    roster: Arc<FixedCrewRoster>,
    dispatch: Arc<FixedDispatchService>,
}

fn fakes() -> (Services, Fakes) {
    let atlas = Arc::new(FixedGeocoder::answering("atlas", 30, 52.0, 4.0)); // slow: must be canceled
    let roster = Arc::new(FixedCrewRoster::default());
    let dispatch = Arc::new(FixedDispatchService::new(true));
    let services = Services {
        atlas: atlas.clone(),
        meridian: Arc::new(FixedGeocoder::answering("meridian", 2, 52.3703, 4.8951)),
        compass: Arc::new(FixedGeocoder::failing("compass")),
        roster: roster.clone(),
        dispatch: dispatch.clone(),
    };
    (services, Fakes { atlas, roster, dispatch })
}

#[test]
#[ignore = "requires dexcli dev"]
fn first_location_wins_two_crews_dispatched_once_and_others_withdrawn() {
    let (services, fakes) = fakes();
    let controller = Controller::start(&server(), services).expect("start");
    let number = unique("inc");
    controller.report_incident(&number, "Dam 1, Amsterdam").expect("report");
    // Reporting the same incident again is harmless; a different address is refused.
    controller.report_incident(&number, "Dam 1, Amsterdam").expect("repeat report");
    assert!(matches!(
        controller.report_incident(&number, "Elsewhere 5"),
        Err(ControllerError::IncidentNumberTaken(_))
    ));

    let (status, state) = controller.wait_until_finished(&number, Duration::from_secs(60)).expect("finish");
    assert_eq!(status, FlowStatus::Completed);
    assert_eq!(state.status, Some(IncidentStatus::Dispatched));
    assert_eq!(state.location_provider.as_deref(), Some("meridian"));
    assert!(state.location.is_some());
    let crews: Vec<_> = state.dispatched_crews.iter().map(|c| c.crew_id.as_str()).collect();
    assert_eq!(crews, ["crew-1", "crew-2"]);

    // The dispatch service timed out after dispatching; the retry must not dispatch again.
    assert_eq!(fakes.dispatch.dispatched_crews(), ["crew-1", "crew-2"]);
    assert!(fakes.dispatch.call_count() > 2, "the timeout was retried");
    // The slow provider's lookup was ended, and the other three stations were withdrawn.
    assert!(fakes.atlas.closed_requests().iter().any(|k| k.contains("atlas")));
    let withdrawn = fakes.roster.withdrawn_requests();
    for n in 3..=5 {
        assert!(withdrawn.iter().any(|k| k.ends_with(&format!("station-{n}"))), "station-{n} withdrawn");
    }
    controller.shutdown();
}

#[test]
#[ignore = "requires dexcli dev"]
fn every_provider_failing_ends_with_location_unavailable() {
    let (mut services, _fakes) = fakes();
    services.atlas = Arc::new(FixedGeocoder::failing("atlas"));
    services.meridian = Arc::new(FixedGeocoder::failing("meridian"));
    let controller = Controller::start(&server(), services).expect("start");
    let number = unique("inc");
    controller.report_incident(&number, "Nowhere").expect("report");
    let (status, state) = controller.wait_until_finished(&number, Duration::from_secs(60)).expect("finish");
    assert_eq!(status, FlowStatus::Failed);
    assert_eq!(state.status, Some(IncidentStatus::LocationUnavailable));
    assert!(state.location.is_none());
    controller.shutdown();
}

/// Dispatch service that is down for the first `down_calls` calls, then behaves like the fixed one.
struct OutageThenFixed {
    down_calls: u32,
    calls: Mutex<u32>,
    inner: Arc<FixedDispatchService>,
}
impl DispatchService for OutageThenFixed {
    fn dispatch(&self, reference: &str, crew_id: &str, incident: &str, location: &Location) -> ServiceResult<()> {
        let mut calls = self.calls.lock().unwrap();
        *calls += 1;
        if *calls <= self.down_calls {
            return Err(ServiceError("dispatch service down".into()));
        }
        drop(calls);
        self.inner.dispatch(reference, crew_id, incident, location)
    }
}

#[test]
#[ignore = "requires dexcli dev"]
fn dispatcher_retry_after_outage_dispatches_each_crew_once() {
    let (mut services, _fakes) = fakes();
    let inner = Arc::new(FixedDispatchService::new(true));
    services.dispatch = Arc::new(OutageThenFixed { down_calls: 5, calls: Mutex::new(0), inner: inner.clone() });
    let controller = Controller::start(&server(), services).expect("start");
    let number = unique("inc");
    assert!(matches!(controller.retry_dispatch(&number), Err(ControllerError::NoActiveIncident(_))));
    controller.report_incident(&number, "Dam 1, Amsterdam").expect("report");
    controller
        .wait_for_status(&number, IncidentStatus::DispatchNeedsAttention, Duration::from_secs(90))
        .expect("needs attention");
    controller.retry_dispatch(&number).expect("retry");
    let (status, state) = controller.wait_until_finished(&number, Duration::from_secs(60)).expect("finish");
    assert_eq!(status, FlowStatus::Completed);
    assert_eq!(state.dispatched_crews.len(), 2);
    assert_eq!(inner.dispatched_crews(), ["crew-1", "crew-2"]);
    controller.shutdown();
}
