use crate::http::{call, Reply};
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];
const CREWS_WANTED: usize = 2;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentReport {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LocateRequest {
    pub incident_number: String,
    pub address: String,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Location {
    pub provider: String,
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StationSearch {
    pub incident_number: String,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewRequest {
    pub incident_number: String,
    pub station_id: String,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CrewAnswer {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewPlan {
    pub incident_number: String,
    pub latitude: f64,
    pub longitude: f64,
    pub crews: Vec<CrewAnswer>,
    pub index: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchRecord {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
    pub dispatch_number: String,
    pub reference: String,
}

pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
pub static INCIDENT: LazyLock<Attribute<IncidentReport>> =
    LazyLock::new(|| Attribute::new("incident"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static GAVE_UP: LazyLock<Attribute<Vec<String>>> =
    LazyLock::new(|| Attribute::new("geocoding-gave-up"));
pub static DISPATCHED: LazyLock<Attribute<Vec<DispatchRecord>>> =
    LazyLock::new(|| Attribute::new("dispatched-crews"));
pub static CREW_ANSWERS: LazyLock<Channel<CrewAnswer>> =
    LazyLock::new(|| Channel::new("crew-answers"));
pub static CREW_FAILURES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("crew-request-failures"));

fn retry(attempts: u32, total: Duration) -> RetryPolicy {
    RetryPolicy::new()
        .initial_interval(Duration::from_secs(1))
        .backoff_coefficient(2.0)
        .maximum_interval(Duration::from_secs(30))
        .maximum_attempts(attempts)
        .total_duration(total)
}

#[derive(Default)]
pub struct IncidentDispatchFlow {
    begin: BeginIncident,
    locate: LocateAddress,
    gave_up: GeocoderGaveUp,
    claim: ClaimLocation,
    stations: FindStations,
    collect: CollectCrews,
    request: RequestCrew,
    request_failed: CrewRequestFailed,
    dispatch: DispatchCrew,
    dispatch_failed: DispatchFailed,
}

impl Flow for IncidentDispatchFlow {
    type StartInput = IncidentReport;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.begin)
            .and(&self.locate)
            .and(&self.gave_up)
            .and(&self.claim)
            .and(&self.stations)
            .and(&self.collect)
            .and(&self.request)
            .and(&self.request_failed)
            .and(&self.dispatch)
            .and(&self.dispatch_failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&INCIDENT)
            .attribute(&LOCATION)
            .attribute(&GAVE_UP)
            .attribute(&DISPATCHED)
            .channel(&CREW_ANSWERS)
            .channel(&CREW_FAILURES)
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Records the incident and asks all three geocoding providers at once."
#[derive(Default)]
struct BeginIncident;
impl Step for BeginIncident {
    type Input = IncidentReport;
    fn execute(&self, context: &mut Context, report: IncidentReport) -> HandlerResult<StepDecision> {
        STATUS.set(context, "locating".to_string())?;
        INCIDENT.set(context, report.clone())?;
        Ok(StepDecision::go_to_many(PROVIDERS.iter().map(|p| {
            StepMovement::to(
                &LocateAddress,
                LocateRequest {
                    incident_number: report.incident_number.clone(),
                    address: report.address.clone(),
                    provider: p.to_string(),
                },
            )
        })))
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Asks one geocoding provider; the first answer cancels the other lookups."
#[derive(Default)]
struct LocateAddress;
impl Step for LocateAddress {
    type Input = LocateRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(4 * 60))
            .heartbeat_timeout(Duration::from_secs(2 * 60))
            .execute_retry(retry(6, Duration::from_secs(15 * 60)))
            .on_execute_failure_proceed_to(&GeocoderGaveUp)
    }
    fn execute(&self, context: &mut Context, req: LocateRequest) -> HandlerResult<StepDecision> {
        let reply = call(
            context,
            true,
            &format!("/geocoding/{}/locate", req.provider),
            Some(json!({"address": req.address, "incident_number": req.incident_number})),
            Duration::from_secs(200),
        )?;
        match reply {
            Reply::Canceled => Ok(StepDecision::dead_end()),
            Reply::Done(200, v) => {
                let location = Location {
                    provider: req.provider.clone(),
                    latitude: num(&v, "latitude")?,
                    longitude: num(&v, "longitude")?,
                    formatted_address: v["formatted_address"].as_str().unwrap_or(&req.address).to_string(),
                };
                Ok(StepDecision::go_to(&ClaimLocation, (req.incident_number, location))
                    .cancel_sibling_step(&LocateAddress))
            }
            Reply::Done(code, v) => Err(HandlerError::new(
                "ProviderUnavailable",
                format!("{} answered {code}: {v}", req.provider),
            )),
        }
    }
}

fn num(v: &Value, key: &str) -> HandlerResult<f64> {
    v[key]
        .as_f64()
        .ok_or_else(|| HandlerError::new("BadResponse", format!("missing {key}")))
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Keeps the first location under a lock so only one provider's answer is used."
#[derive(Default)]
struct ClaimLocation;
impl Step for ClaimLocation {
    type Input = (String, Location);
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(LOCATION.lock())
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let (incident_number, location) = input;
        if LOCATION.get(context)?.is_some() {
            return Ok(StepDecision::dead_end());
        }
        LOCATION.set(context, location.clone())?;
        STATUS.set(context, "location-found".to_string())?;
        Ok(StepDecision::go_to(
            &FindStations,
            StationSearch { incident_number, latitude: location.latitude, longitude: location.longitude },
        )
        .cancel_step(&LocateAddress)
        .cancel_step(&GeocoderGaveUp))
    }
}

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Gives up on a failing provider; fails the incident when all three have failed."
#[derive(Default)]
struct GeocoderGaveUp;
impl Step for GeocoderGaveUp {
    type Input = LocateRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(GAVE_UP.lock())
    }
    fn execute(&self, context: &mut Context, req: LocateRequest) -> HandlerResult<StepDecision> {
        let mut gone = GAVE_UP.get(context)?.unwrap_or_default();
        if !gone.contains(&req.provider) {
            gone.push(req.provider.clone());
        }
        GAVE_UP.set(context, gone.clone())?;
        if gone.len() >= PROVIDERS.len() && LOCATION.get(context)?.is_none() {
            STATUS.set(context, "location-failed: all geocoding providers failed".to_string())?;
            return Ok(StepDecision::force_fail("no geocoding provider could locate the address"));
        }
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Finds the five nearest stations and asks each for a crew."
#[derive(Default)]
struct FindStations;
impl Step for FindStations {
    type Input = StationSearch;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .execute_retry(retry(5, Duration::from_secs(5 * 60)))
    }
    fn execute(&self, context: &mut Context, s: StationSearch) -> HandlerResult<StepDecision> {
        let reply = call(
            context,
            false,
            &format!("/stations/nearest?latitude={}&longitude={}", s.latitude, s.longitude),
            None,
            Duration::from_secs(30),
        )?;
        let v = match reply {
            Reply::Canceled => return Ok(StepDecision::dead_end()),
            Reply::Done(200, v) => v,
            Reply::Done(code, v) => {
                return Err(HandlerError::new("DirectoryError", format!("{code}: {v}")))
            }
        };
        let ids: Vec<String> = v["stations"]
            .as_array()
            .ok_or_else(|| HandlerError::new("BadResponse", "no stations"))?
            .iter()
            .filter_map(|x| x["station_id"].as_str().map(String::from))
            .take(5)
            .collect();
        STATUS.set(context, "requesting-crews".to_string())?;
        let mut moves = vec![StepMovement::to(&CollectCrews, (s.clone(), ids.len()))];
        for id in ids {
            moves.push(StepMovement::to(
                &RequestCrew,
                CrewRequest {
                    incident_number: s.incident_number.clone(),
                    station_id: id,
                    latitude: s.latitude,
                    longitude: s.longitude,
                },
            ));
        }
        Ok(StepDecision::go_to_many(moves))
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Asks one station for a crew; closing the request withdraws it."
#[derive(Default)]
struct RequestCrew;
impl Step for RequestCrew {
    type Input = CrewRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(6 * 60))
            .heartbeat_timeout(Duration::from_secs(2 * 60))
            .execute_retry(retry(3, Duration::from_secs(20 * 60)))
            .on_execute_failure_proceed_to(&CrewRequestFailed)
    }
    fn execute(&self, context: &mut Context, r: CrewRequest) -> HandlerResult<StepDecision> {
        let reply = call(
            context,
            true,
            &format!("/rostering/stations/{}/crew-requests", r.station_id),
            Some(json!({"incident_number": r.incident_number, "latitude": r.latitude, "longitude": r.longitude})),
            Duration::from_secs(330),
        )?;
        match reply {
            Reply::Canceled => Ok(StepDecision::dead_end()),
            Reply::Done(200, v) => {
                let answer = CrewAnswer {
                    station_id: r.station_id.clone(),
                    crew_id: v["crew_id"]
                        .as_str()
                        .ok_or_else(|| HandlerError::new("BadResponse", "no crew_id"))?
                        .to_string(),
                    arrival_estimate_minutes: v["arrival_estimate_minutes"].as_i64().unwrap_or(0),
                };
                CREW_ANSWERS.publish(context, answer)?;
                Ok(StepDecision::dead_end())
            }
            Reply::Done(code, v) => Err(HandlerError::new("RosteringError", format!("{code}: {v}"))),
        }
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Counts a station whose crew request kept failing."
#[derive(Default)]
struct CrewRequestFailed;
impl Step for CrewRequestFailed {
    type Input = CrewRequest;
    fn execute(&self, context: &mut Context, r: CrewRequest) -> HandlerResult<StepDecision> {
        CREW_FAILURES.publish(context, r.station_id)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Crews"
// dex:explanation text:"Waits for the first two crews, withdraws all other requests, and starts dispatching."
#[derive(Default)]
struct CollectCrews;
impl Step for CollectCrews {
    type Input = (StationSearch, usize);
    fn wait_for(&self, _c: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let stations = input.1;
        // Cannot reach two answers once all but one station have failed.
        let fail_at = stations.saturating_sub(CREWS_WANTED - 1).max(1);
        Ok(Wait::any_of([
            CREW_ANSWERS.for_n(CREWS_WANTED),
            CREW_FAILURES.at_least(fail_at),
        ]))
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let s = input.0;
        let crews = CREW_ANSWERS.condition_results(context)?;
        if crews.len() < CREWS_WANTED {
            STATUS.set(context, "crews-unavailable: fewer than two stations answered".to_string())?;
            return Ok(StepDecision::force_fail("fewer than two crews available")
                .cancel_step(&RequestCrew));
        }
        STATUS.set(context, "dispatching".to_string())?;
        Ok(StepDecision::go_to(
            &DispatchCrew,
            CrewPlan {
                incident_number: s.incident_number,
                latitude: s.latitude,
                longitude: s.longitude,
                crews: crews.into_iter().take(CREWS_WANTED).collect(),
                index: 0,
            },
        )
        .cancel_step(&RequestCrew)
        .cancel_step(&CrewRequestFailed))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatches one chosen crew under a fixed reference so repeats are dropped."
#[derive(Default)]
struct DispatchCrew;
impl Step for DispatchCrew {
    type Input = CrewPlan;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(2 * 60))
            .execute_retry(retry(20, Duration::from_secs(30 * 60)))
            .on_execute_failure_proceed_to(&DispatchFailed)
    }
    fn execute(&self, context: &mut Context, plan: CrewPlan) -> HandlerResult<StepDecision> {
        let crew = plan.crews[plan.index].clone();
        // Stable across retries, Workers and time travel: derived from business data only.
        let reference = format!("{}/{}/{}", plan.incident_number, crew.station_id, crew.crew_id);
        let reply = call(
            context,
            true,
            "/dispatch/crews",
            Some(json!({
                "reference": reference,
                "incident_number": plan.incident_number,
                "station_id": crew.station_id,
                "crew_id": crew.crew_id,
                "latitude": plan.latitude,
                "longitude": plan.longitude,
            })),
            Duration::from_secs(60),
        )?;
        let v = match reply {
            Reply::Canceled => return Ok(StepDecision::dead_end()),
            Reply::Done(200, v) => v,
            // 504 means "applied, but timed out": retrying with the same reference is safe.
            Reply::Done(code, v) => {
                return Err(HandlerError::new("DispatchError", format!("{code}: {v}")))
            }
        };
        let mut done = DISPATCHED.get(context)?.unwrap_or_default();
        done.push(DispatchRecord {
            station_id: crew.station_id,
            crew_id: crew.crew_id,
            arrival_estimate_minutes: crew.arrival_estimate_minutes,
            dispatch_number: v["dispatch_number"].as_str().unwrap_or("").to_string(),
            reference,
        });
        DISPATCHED.set(context, done.clone())?;
        if plan.index + 1 < plan.crews.len() {
            Ok(StepDecision::go_to(&DispatchCrew, CrewPlan { index: plan.index + 1, ..plan }))
        } else {
            STATUS.set(context, "dispatched".to_string())?;
            Ok(StepDecision::graceful_complete("dispatched".to_string()))
        }
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Marks the incident for manual follow-up when a dispatch kept failing."
#[derive(Default)]
struct DispatchFailed;
impl Step for DispatchFailed {
    type Input = CrewPlan;
    fn execute(&self, context: &mut Context, plan: CrewPlan) -> HandlerResult<StepDecision> {
        let crew = &plan.crews[plan.index];
        STATUS.set(
            context,
            format!("dispatch-failed: crew {} may or may not be dispatched; check manually", crew.crew_id),
        )?;
        Ok(StepDecision::force_fail("dispatch failed"))
    }
}
