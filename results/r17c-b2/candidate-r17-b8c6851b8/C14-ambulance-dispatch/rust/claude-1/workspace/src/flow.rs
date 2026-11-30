use crate::http::{base_url, call, Outcome};
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::LazyLock;
use std::time::Duration;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentRequest {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LocateInput {
    pub incident_number: String,
    pub address: String,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Location {
    pub provider: String,
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LocationFound {
    pub incident_number: String,
    pub location: Location,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewRequestInput {
    pub incident_number: String,
    pub station_id: String,
    pub latitude: f64,
    pub longitude: f64,
    pub station_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CrewAnswer {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewAnswered {
    pub request: CrewRequestInput,
    pub answer: CrewAnswer,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct CrewState {
    pub answers: Vec<CrewAnswer>,
    pub failed_stations: Vec<String>,
    pub decided: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchInput {
    pub incident_number: String,
    pub crew: CrewAnswer,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DispatchedCrew {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
    pub dispatch_number: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DispatchState {
    pub dispatched: Vec<DispatchedCrew>,
    pub failed_crews: Vec<String>,
}

/// What dispatchers see.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentView {
    pub status: String,
    pub location: Option<Location>,
    pub crew_answers: Vec<CrewAnswer>,
    pub dispatched_crews: Vec<DispatchedCrew>,
}

pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static GIVEN_UP: LazyLock<Attribute<Vec<String>>> =
    LazyLock::new(|| Attribute::new("given-up-providers"));
pub static CREW_STATE: LazyLock<Attribute<CrewState>> =
    LazyLock::new(|| Attribute::new("crew-state"));
pub static DISPATCH_STATE: LazyLock<Attribute<DispatchState>> =
    LazyLock::new(|| Attribute::new("dispatch-state"));

const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];

fn locate_retry() -> RetryPolicy {
    RetryPolicy::new()
        .initial_interval(Duration::from_secs(1))
        .backoff_coefficient(2.0)
        .maximum_interval(Duration::from_secs(20))
        .maximum_attempts(6)
        .total_duration(Duration::from_secs(20 * 60))
}

fn locate(context: &mut Context, input: &LocateInput) -> HandlerResult<Option<LocationFound>> {
    let url = format!("{}/geocoding/{}/locate", base_url(), input.provider);
    let body = json!({"address": input.address, "incident_number": input.incident_number});
    match call(context, Some(body), url, Duration::from_secs(200))? {
        Outcome::Cancelled => Ok(None),
        Outcome::Response(200, v) => {
            let location: Location = serde_json::from_value(v)
                .map_err(|e| HandlerError::new("BadResponse", e.to_string()))?;
            Ok(Some(LocationFound { incident_number: input.incident_number.clone(), location }))
        }
        Outcome::Response(status, _) => {
            Err(HandlerError::new("ProviderFailed", format!("{} answered {status}", input.provider)))
        }
    }
}

fn locate_options() -> StepOptions<LocateInput> {
    StepOptions::new()
        .execute_method_timeout(Duration::from_secs(230))
        .heartbeat_timeout(Duration::from_secs(300))
        .execute_retry(locate_retry())
        .on_execute_failure_proceed_to(&GiveUpProvider)
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Asks one geocoding provider for the address; the first answer wins and cancels the others."
#[derive(Default)]
pub struct LocateAtlasGeo;
impl Step for LocateAtlasGeo {
    type Input = LocateInput;
    fn options(&self) -> StepOptions<Self::Input> {
        locate_options()
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        match locate(context, &input)? {
            None => Ok(StepDecision::dead_end()),
            Some(found) => Ok(StepDecision::go_to(&AcceptLocation, found)
                .cancel_sibling_step(&LocateBeaconMaps)
                .cancel_sibling_step(&LocateCompassLocate)),
        }
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Asks one geocoding provider for the address; the first answer wins and cancels the others."
#[derive(Default)]
pub struct LocateBeaconMaps;
impl Step for LocateBeaconMaps {
    type Input = LocateInput;
    fn options(&self) -> StepOptions<Self::Input> {
        locate_options()
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        match locate(context, &input)? {
            None => Ok(StepDecision::dead_end()),
            Some(found) => Ok(StepDecision::go_to(&AcceptLocation, found)
                .cancel_sibling_step(&LocateAtlasGeo)
                .cancel_sibling_step(&LocateCompassLocate)),
        }
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Asks one geocoding provider for the address; the first answer wins and cancels the others."
#[derive(Default)]
pub struct LocateCompassLocate;
impl Step for LocateCompassLocate {
    type Input = LocateInput;
    fn options(&self) -> StepOptions<Self::Input> {
        locate_options()
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        match locate(context, &input)? {
            None => Ok(StepDecision::dead_end()),
            Some(found) => Ok(StepDecision::go_to(&AcceptLocation, found)
                .cancel_sibling_step(&LocateAtlasGeo)
                .cancel_sibling_step(&LocateBeaconMaps)),
        }
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Starts the three geocoding lookups in parallel."
#[derive(Default)]
pub struct StartLocating;
impl Step for StartLocating {
    type Input = IncidentRequest;
    fn execute(&self, _c: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mk = |p: &str| LocateInput {
            incident_number: input.incident_number.clone(),
            address: input.address.clone(),
            provider: p.to_string(),
        };
        STATUS.set(_c, "locating".to_string())?;
        Ok(StepDecision::go_to_many([
            StepMovement::to(&LocateAtlasGeo, mk(PROVIDERS[0])),
            StepMovement::to(&LocateBeaconMaps, mk(PROVIDERS[1])),
            StepMovement::to(&LocateCompassLocate, mk(PROVIDERS[2])),
        ]))
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Records the first location returned and ignores later ones."
#[derive(Default)]
pub struct AcceptLocation;
impl Step for AcceptLocation {
    type Input = LocationFound;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(LOCATION.lock())
    }
    fn execute(&self, context: &mut Context, found: Self::Input) -> HandlerResult<StepDecision> {
        if LOCATION.get(context)?.is_some() {
            return Ok(StepDecision::dead_end());
        }
        LOCATION.set(context, found.location.clone())?;
        STATUS.set(context, "requesting-crews".to_string())?;
        Ok(StepDecision::go_to(&PlanCrews, found))
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Gives up on a provider that kept failing; fails the incident when all three are gone."
#[derive(Default)]
pub struct GiveUpProvider;
impl Step for GiveUpProvider {
    type Input = LocateInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(LOCATION.lock())
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if LOCATION.get(context)?.is_some() {
            return Ok(StepDecision::dead_end());
        }
        let mut given_up = GIVEN_UP.get(context)?.unwrap_or_default();
        if !given_up.contains(&input.provider) {
            given_up.push(input.provider.clone());
        }
        let all = given_up.len() >= PROVIDERS.len();
        GIVEN_UP.set(context, given_up)?;
        if all {
            STATUS.set(context, "location-failed".to_string())?;
            return Ok(StepDecision::force_fail("no geocoding provider could locate the address"));
        }
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Finds the five nearest stations and asks each for a crew."
#[derive(Default)]
pub struct PlanCrews;
impl Step for PlanCrews {
    type Input = LocationFound;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .heartbeat_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_attempts(8)
                    .total_duration(Duration::from_secs(10 * 60)),
            )
    }
    fn execute(&self, context: &mut Context, found: Self::Input) -> HandlerResult<StepDecision> {
        let (lat, lon) = (found.location.latitude, found.location.longitude);
        let url = format!("{}/stations/nearest?latitude={lat}&longitude={lon}", base_url());
        let stations: Vec<String> = match call(context, None, url, Duration::from_secs(20))? {
            Outcome::Cancelled => return Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => v["stations"]
                .as_array()
                .map(|a| a.iter().filter_map(|s| s["station_id"].as_str().map(String::from)).collect())
                .unwrap_or_default(),
            Outcome::Response(s, _) => {
                return Err(HandlerError::new("DirectoryFailed", format!("status {s}")))
            }
        };
        if stations.len() < 2 {
            STATUS.set(context, "no-stations".to_string())?;
            return Ok(StepDecision::force_fail("fewer than two stations available"));
        }
        let n = stations.len() as u32;
        Ok(StepDecision::go_to_many(stations.into_iter().take(5).map(|station_id| {
            StepMovement::to(
                &RequestCrew,
                CrewRequestInput {
                    incident_number: found.incident_number.clone(),
                    station_id,
                    latitude: lat,
                    longitude: lon,
                    station_count: n.min(5),
                },
            )
        })))
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Holds one open crew request at a station; closing it withdraws the request."
#[derive(Default)]
pub struct RequestCrew;
impl Step for RequestCrew {
    type Input = CrewRequestInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(330))
            .heartbeat_timeout(Duration::from_secs(400))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(20))
                    .maximum_attempts(4)
                    .total_duration(Duration::from_secs(30 * 60)),
            )
            .on_execute_failure_proceed_to(&StationFailed)
    }
    fn execute(&self, context: &mut Context, req: Self::Input) -> HandlerResult<StepDecision> {
        let url = format!("{}/rostering/stations/{}/crew-requests", base_url(), req.station_id);
        let body = json!({"incident_number": req.incident_number, "latitude": req.latitude, "longitude": req.longitude});
        match call(context, Some(body), url, Duration::from_secs(310))? {
            Outcome::Cancelled => Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => {
                let answer: CrewAnswer = serde_json::from_value(v)
                    .map_err(|e| HandlerError::new("BadResponse", e.to_string()))?;
                Ok(StepDecision::go_to(&RecordCrew, CrewAnswered { request: req, answer }))
            }
            Outcome::Response(s, _) => {
                Err(HandlerError::new("RosterFailed", format!("{} answered {s}", req.station_id)))
            }
        }
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Counts crew answers; the second one dispatches both crews and withdraws the other requests."
#[derive(Default)]
pub struct RecordCrew;
impl Step for RecordCrew {
    type Input = CrewAnswered;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(CREW_STATE.lock())
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = CREW_STATE.get(context)?.unwrap_or_default();
        if state.decided || state.answers.iter().any(|a| a.station_id == input.answer.station_id) {
            return Ok(StepDecision::dead_end());
        }
        state.answers.push(input.answer.clone());
        if state.answers.len() < 2 {
            CREW_STATE.set(context, state)?;
            return Ok(StepDecision::dead_end());
        }
        state.decided = true;
        let movements: Vec<StepMovement> = state
            .answers
            .iter()
            .take(2)
            .map(|crew| {
                StepMovement::to(
                    &DispatchCrew,
                    DispatchInput {
                        incident_number: input.request.incident_number.clone(),
                        crew: crew.clone(),
                        latitude: input.request.latitude,
                        longitude: input.request.longitude,
                    },
                )
            })
            .collect();
        CREW_STATE.set(context, state)?;
        STATUS.set(context, "dispatching".to_string())?;
        Ok(StepDecision::go_to_many(movements).cancel_step(&RequestCrew))
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Records a station whose crew request kept failing; fails the incident if two crews can no longer be found."
#[derive(Default)]
pub struct StationFailed;
impl Step for StationFailed {
    type Input = CrewRequestInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(CREW_STATE.lock())
    }
    fn execute(&self, context: &mut Context, req: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = CREW_STATE.get(context)?.unwrap_or_default();
        if state.decided {
            return Ok(StepDecision::dead_end());
        }
        if !state.failed_stations.contains(&req.station_id) {
            state.failed_stations.push(req.station_id.clone());
        }
        let possible = req.station_count as usize - state.failed_stations.len();
        let hopeless = possible < 2;
        CREW_STATE.set(context, state)?;
        if hopeless {
            STATUS.set(context, "crews-unavailable".to_string())?;
            return Ok(StepDecision::force_fail("fewer than two stations answered"));
        }
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatches one crew with a reference derived from the incident and crew, so repeats are dropped."
#[derive(Default)]
pub struct DispatchCrew;
impl Step for DispatchCrew {
    type Input = DispatchInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .heartbeat_timeout(Duration::from_secs(90))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(30))
                    .total_duration(Duration::from_secs(30 * 60)),
            )
            .on_execute_failure_proceed_to(&DispatchFailed)
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let reference = format!("{}:{}", input.incident_number, input.crew.crew_id);
        let body = json!({
            "reference": reference,
            "incident_number": input.incident_number,
            "station_id": input.crew.station_id,
            "crew_id": input.crew.crew_id,
            "latitude": input.latitude,
            "longitude": input.longitude,
        });
        let url = format!("{}/dispatch/crews", base_url());
        match call(context, Some(body), url, Duration::from_secs(45))? {
            Outcome::Cancelled => Ok(StepDecision::dead_end()),
            // A 504 may mean it was applied; retrying with the same reference is safe.
            Outcome::Response(200, v) => Ok(StepDecision::go_to(
                &RecordDispatch,
                DispatchedCrew {
                    station_id: input.crew.station_id,
                    crew_id: input.crew.crew_id,
                    arrival_estimate_minutes: input.crew.arrival_estimate_minutes,
                    dispatch_number: v["dispatch_number"].as_str().unwrap_or_default().to_string(),
                },
            )),
            Outcome::Response(s, _) => Err(HandlerError::new("DispatchFailed", format!("status {s}"))),
        }
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Records a dispatched crew and completes when both are done."
#[derive(Default)]
pub struct RecordDispatch;
impl Step for RecordDispatch {
    type Input = DispatchedCrew;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(DISPATCH_STATE.lock())
    }
    fn execute(&self, context: &mut Context, crew: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = DISPATCH_STATE.get(context)?.unwrap_or_default();
        if !state.dispatched.iter().any(|d| d.crew_id == crew.crew_id) {
            state.dispatched.push(crew);
        }
        if state.dispatched.len() + state.failed_crews.len() < 2 {
            DISPATCH_STATE.set(context, state)?;
            return Ok(StepDecision::dead_end());
        }
        let ok = state.failed_crews.is_empty();
        DISPATCH_STATE.set(context, state)?;
        if ok {
            STATUS.set(context, "dispatched".to_string())?;
            Ok(StepDecision::graceful_complete("dispatched".to_string()))
        } else {
            STATUS.set(context, "dispatch-incomplete".to_string())?;
            Ok(StepDecision::force_fail("a crew could not be dispatched"))
        }

    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Records a crew that could not be dispatched."
#[derive(Default)]
pub struct DispatchFailed;
impl Step for DispatchFailed {
    type Input = DispatchInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(DISPATCH_STATE.lock())
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = DISPATCH_STATE.get(context)?.unwrap_or_default();
        if !state.failed_crews.contains(&input.crew.crew_id) {
            state.failed_crews.push(input.crew.crew_id);
        }
        if state.dispatched.len() + state.failed_crews.len() < 2 {
            DISPATCH_STATE.set(context, state)?;
            return Ok(StepDecision::dead_end());
        }
        let ok = state.failed_crews.is_empty();
        DISPATCH_STATE.set(context, state)?;
        if ok {
            STATUS.set(context, "dispatched".to_string())?;
            Ok(StepDecision::graceful_complete("dispatched".to_string()))
        } else {
            STATUS.set(context, "dispatch-incomplete".to_string())?;
            Ok(StepDecision::force_fail("a crew could not be dispatched"))
        }

    }
}

#[derive(Default)]
pub struct IncidentFlow {
    start_locating: StartLocating,
    atlas: LocateAtlasGeo,
    beacon: LocateBeaconMaps,
    compass: LocateCompassLocate,
    accept: AcceptLocation,
    give_up: GiveUpProvider,
    plan: PlanCrews,
    request: RequestCrew,
    record_crew: RecordCrew,
    station_failed: StationFailed,
    dispatch: DispatchCrew,
    record_dispatch: RecordDispatch,
    dispatch_failed: DispatchFailed,
}

impl Flow for IncidentFlow {
    type StartInput = IncidentRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_locating)
            .and(&self.atlas)
            .and(&self.beacon)
            .and(&self.compass)
            .and(&self.accept)
            .and(&self.give_up)
            .and(&self.plan)
            .and(&self.request)
            .and(&self.record_crew)
            .and(&self.station_failed)
            .and(&self.dispatch)
            .and(&self.record_dispatch)
            .and(&self.dispatch_failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&LOCATION)
            .attribute(&GIVEN_UP)
            .attribute(&CREW_STATE)
            .attribute(&DISPATCH_STATE)
    }
}
