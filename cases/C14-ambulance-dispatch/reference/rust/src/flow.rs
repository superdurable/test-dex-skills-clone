//! AmbulanceDispatchFlow: locate the address with three providers, then dispatch the first two of five crews.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::dispatch_services::{
    dispatch_crew, locate_address, request_crew, CrewOffer, Location, RequestCanceled,
    StationDirectory, GEOCODING_PROVIDERS,
};

pub const STATIONS_ASKED: usize = 5;
pub const CREWS_DISPATCHED: usize = 2;

pub static INCIDENT_LOCATION: LazyLock<Attribute<Location>> =
    LazyLock::new(|| Attribute::new("incident-location"));
pub static LOCATION_PROVIDER: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("location-provider"));
pub static DISPATCHED_CREWS: LazyLock<Attribute<Vec<DispatchedCrew>>> =
    LazyLock::new(|| Attribute::new("dispatched-crews"));
// One round: five station branches and the join that takes the first two offers.
static CREW_OFFERED: LazyLock<Join<CrewOffer>> = LazyLock::new(|| Join::new("crew-offered"));

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentReport {
    pub incident_number: String,
    pub caller_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddressLookup {
    pub incident_number: String,
    pub caller_address: String,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocatedIncident {
    pub incident_number: String,
    pub location: Location,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewRequest {
    pub incident_number: String,
    pub station_id: String,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewSelection {
    pub incident_number: String,
    pub location: Location,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewDispatch {
    pub incident_number: String,
    pub location: Location,
    pub crews: Vec<CrewOffer>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchedCrew {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
    pub dispatch_reference: String,
}

#[derive(Default)]
pub struct AmbulanceDispatchFlow {
    start_locating: StartLocating,
    locate_address: LocateAddress,
    record_provider_failure: RecordProviderFailure,
    ask_stations: AskStations,
    request_crew: RequestCrew,
    accept_first_two_crews: AcceptFirstTwoCrews,
    dispatch_crews: DispatchCrews,
}

impl Flow for AmbulanceDispatchFlow {
    type StartInput = IncidentReport;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_locating)
            .and(&self.locate_address)
            .and(&self.record_provider_failure)
            .and(&self.ask_stations)
            .and(&self.request_crew)
            .and(&self.accept_first_two_crews)
            .and(&self.dispatch_crews)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT_LOCATION)
            .attribute(&LOCATION_PROVIDER)
            .attribute(&DISPATCHED_CREWS)
            .join(&CREW_OFFERED)
    }
}

fn canceled_request_error(error: RequestCanceled) -> HandlerError {
    HandlerError::new("RequestCanceled", error.to_string())
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Ask the three geocoding providers for the caller's address at the same time."
#[derive(Default)]
struct StartLocating;

impl Step for StartLocating {
    type Input = IncidentReport;

    fn step_type(&self) -> &'static str {
        "StartLocating"
    }

    fn execute(&self, _: &mut Context, incident: IncidentReport) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to_many(GEOCODING_PROVIDERS.iter().map(
            |provider| {
                StepMovement::to(
                    &LocateAddress,
                    AddressLookup {
                        incident_number: incident.incident_number.clone(),
                        caller_address: incident.caller_address.clone(),
                        provider: provider.to_string(),
                    },
                )
            },
        )))
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Locate the address with one provider; the first location found ends the other lookups."
#[derive(Default)]
struct LocateAddress;

impl Step for LocateAddress {
    type Input = AddressLookup;

    fn step_type(&self) -> &'static str {
        "LocateAddress"
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(5 * 60))
            .heartbeat_timeout(Duration::from_secs(5 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_attempts(3),
            )
            .on_execute_failure_proceed_to(&RecordProviderFailure)
    }

    fn execute(&self, context: &mut Context, lookup: AddressLookup) -> HandlerResult<StepDecision> {
        let location = locate_address(&lookup.provider, &lookup.caller_address, || {
            context.is_cancelled()
        })
        .map_err(canceled_request_error)?;
        INCIDENT_LOCATION.set(context, location.clone())?;
        LOCATION_PROVIDER.set(context, lookup.provider.clone())?;
        Ok(StepDecision::go_to(
            &AskStations,
            LocatedIncident {
                incident_number: lookup.incident_number,
                location,
            },
        )
        .cancel_sibling_step(&LocateAddress))
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Give up on a provider that keeps failing; the other lookups still count."
#[derive(Default)]
struct RecordProviderFailure;

impl Step for RecordProviderFailure {
    type Input = AddressLookup;

    fn step_type(&self) -> &'static str {
        "RecordProviderFailure"
    }

    fn execute(&self, _: &mut Context, lookup: AddressLookup) -> HandlerResult<StepDecision> {
        eprintln!(
            "geocoding provider {} gave up on incident {}",
            lookup.provider, lookup.incident_number
        );
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask the five nearest stations for a crew and wait for the first two offers."
#[derive(Default)]
struct AskStations;

impl Step for AskStations {
    type Input = LocatedIncident;

    fn step_type(&self) -> &'static str {
        "AskStations"
    }

    fn execute(&self, context: &mut Context, incident: LocatedIncident) -> HandlerResult<StepDecision> {
        let station_ids = StationDirectory.nearest_stations(&incident.location, STATIONS_ASKED);
        let incident_number = incident.incident_number.clone();
        let branches = station_ids
            .into_iter()
            .map(|station_id| {
                let incident_number = incident_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RequestCrew,
                        CrewRequest {
                            incident_number,
                            station_id,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = CREW_OFFERED.fork(context, branches, |round| {
            StepMovement::to(
                &AcceptFirstTwoCrews,
                CrewSelection {
                    incident_number: incident.incident_number.clone(),
                    location: incident.location.clone(),
                    round,
                },
            )
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask one station's rostering system for a crew and its arrival estimate."
#[derive(Default)]
struct RequestCrew;

impl Step for RequestCrew {
    type Input = CrewRequest;

    fn step_type(&self) -> &'static str {
        "RequestCrew"
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(10 * 60))
            .heartbeat_timeout(Duration::from_secs(10 * 60))
    }

    fn execute(&self, context: &mut Context, request: CrewRequest) -> HandlerResult<StepDecision> {
        let offer = request_crew(&request.station_id, &request.incident_number, || {
            context.is_cancelled()
        })
        .map_err(canceled_request_error)?;
        CREW_OFFERED.end_branch(context, &request.round, offer)
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Take the first two crew offers and withdraw the requests to the other stations."
#[derive(Default)]
struct AcceptFirstTwoCrews;

impl Step for AcceptFirstTwoCrews {
    type Input = CrewSelection;

    fn step_type(&self) -> &'static str {
        "AcceptFirstTwoCrews"
    }

    fn wait_for(&self, _: &mut Context, selection: CrewSelection) -> HandlerResult<Wait> {
        Ok(Wait::until(
            CREW_OFFERED.for_branches(&selection.round, CREWS_DISPATCHED),
        ))
    }

    fn execute(&self, context: &mut Context, selection: CrewSelection) -> HandlerResult<StepDecision> {
        // A cancelling round is never reset: canceled stations never report.
        let crews = CREW_OFFERED.branch_results(context, &selection.round)?;
        Ok(StepDecision::go_to(
            &DispatchCrews,
            CrewDispatch {
                incident_number: selection.incident_number,
                location: selection.location,
                crews,
            },
        )
        .cancel_sibling_step(&RequestCrew))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both accepted crews with a stable reference per crew and record them."
#[derive(Default)]
struct DispatchCrews;

impl Step for DispatchCrews {
    type Input = CrewDispatch;

    fn step_type(&self) -> &'static str {
        "DispatchCrews"
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_method_timeout(Duration::from_secs(60))
    }

    fn execute(&self, context: &mut Context, dispatch: CrewDispatch) -> HandlerResult<StepDecision> {
        let mut dispatched = Vec::with_capacity(dispatch.crews.len());
        for crew in dispatch.crews {
            let dispatch_reference = format!("{}-crew-{}", context.flow_id(), crew.station_id);
            dispatch_crew(&crew, &dispatch.location, &dispatch_reference);
            dispatched.push(DispatchedCrew {
                station_id: crew.station_id,
                crew_id: crew.crew_id,
                arrival_estimate_minutes: crew.arrival_estimate_minutes,
                dispatch_reference,
            });
        }
        DISPATCHED_CREWS.set(context, dispatched.clone())?;
        Ok(StepDecision::graceful_complete(dispatched))
    }
}
