//! IncidentFlow: locate the address (first of three providers wins), ask the five
//! nearest stations for a crew, dispatch the first two crews that answer.
use crate::http::{call, Outcome};
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

pub const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];
const CREWS_NEEDED: usize = 2;

// ---------- durable types ----------

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentRequest {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub provider: String,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LookupInput {
    pub incident_number: String,
    pub address: String,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LookupMessage {
    pub provider: String,
    pub location: Option<Location>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FindStationsInput {
    pub incident_number: String,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewRequestInput {
    pub incident_number: String,
    pub station_id: String,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CrewOffer {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewMessage {
    pub station_id: String,
    pub offer: Option<CrewOffer>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AwaitLocationInput {
    pub failures: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AwaitCrewsInput {
    pub incident_number: String,
    pub latitude: f64,
    pub longitude: f64,
    pub expected: usize,
    pub offers: Vec<CrewOffer>,
    pub failures: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchInput {
    pub incident_number: String,
    pub latitude: f64,
    pub longitude: f64,
    pub offer: CrewOffer,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchRecord {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: i64,
    pub status: String,
    pub dispatch_number: Option<String>,
}

/// What dispatchers see.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentView {
    pub incident_number: String,
    pub address: String,
    pub status: String,
    pub location: Option<Location>,
    pub crew_offers: Vec<CrewOffer>,
    pub dispatched: Vec<DispatchRecord>,
}

// ---------- schema ----------

pub static INCIDENT_NUMBER: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("incident-number"));
pub static ADDRESS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("address"));
pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("status"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static CREW_OFFERS: LazyLock<Attribute<Vec<CrewOffer>>> = LazyLock::new(|| Attribute::new("crew-offers"));
pub static DISPATCHES: LazyLock<AttributeMap<DispatchRecord>> = LazyLock::new(|| AttributeMap::new("dispatches"));
pub static LOOKUP_RESULTS: LazyLock<Channel<LookupMessage>> = LazyLock::new(|| Channel::new("lookup-results"));
pub static CREW_ANSWERS: LazyLock<Channel<CrewMessage>> = LazyLock::new(|| Channel::new("crew-answers"));

pub const GET_INCIDENT: Rpc<(), IncidentView> = Rpc::new("GetIncident");

fn err(kind: &str, msg: impl Into<String>) -> HandlerError {
    HandlerError::new(kind, msg)
}

// ---------- Flow ----------

#[derive(Default)]
pub struct IncidentFlow {
    start: ReceiveIncident,
    locate: LocateAddress,
    locate_failed: LocateFailed,
    await_location: AwaitLocation,
    find_stations: FindStations,
    request_crew: RequestCrew,
    crew_request_failed: CrewRequestFailed,
    await_crews: AwaitCrews,
    dispatch: DispatchCrew,
    dispatch_unconfirmed: DispatchUnconfirmed,
}

impl Flow for IncidentFlow {
    type StartInput = IncidentRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start)
            .and(&self.locate)
            .and(&self.locate_failed)
            .and(&self.await_location)
            .and(&self.find_stations)
            .and(&self.request_crew)
            .and(&self.crew_request_failed)
            .and(&self.await_crews)
            .and(&self.dispatch)
            .and(&self.dispatch_unconfirmed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT_NUMBER)
            .attribute(&ADDRESS)
            .attribute(&STATUS)
            .attribute(&LOCATION)
            .attribute(&CREW_OFFERS)
            .attribute_map(&DISPATCHES)
            .channel(&LOOKUP_RESULTS)
            .channel(&CREW_ANSWERS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function_without_input(
            GET_INCIDENT.load_attribute_map(&DISPATCHES),
            Self::get_incident,
        )
    }
}

impl IncidentFlow {
    fn get_incident(&self, context: &mut Context) -> HandlerResult<RpcResult<IncidentView>> {
        let mut dispatched = Vec::new();
        for key in DISPATCHES.all_instance_keys(context)? {
            if let Some(record) = DISPATCHES.get(context, &key)? {
                dispatched.push(record);
            }
        }
        dispatched.sort_by(|a, b| a.crew_id.cmp(&b.crew_id));
        let offers = CREW_OFFERS.get(context)?.unwrap_or_default();
        let mut status = STATUS.get(context)?.unwrap_or_else(|| "new".into());
        if status == "dispatching" && !dispatched.is_empty() && dispatched.len() >= offers.len().min(CREWS_NEEDED) {
            status = if dispatched.iter().all(|d| d.status == "dispatched") {
                "dispatched".into()
            } else {
                "dispatched-with-unconfirmed-crews".into()
            };
        }
        Ok(RpcResult::new(IncidentView {
            incident_number: INCIDENT_NUMBER.get(context)?.unwrap_or_default(),
            address: ADDRESS.get(context)?.unwrap_or_default(),
            status,
            location: LOCATION.get(context)?,
            crew_offers: offers,
            dispatched,
        }))
    }
}

// ---------- Steps ----------

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Records the incident and starts the three geocoding lookups in parallel."
#[derive(Default)]
struct ReceiveIncident;

impl Step for ReceiveIncident {
    type Input = IncidentRequest;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        INCIDENT_NUMBER.set(context, input.incident_number.clone())?;
        ADDRESS.set(context, input.address.clone())?;
        STATUS.set(context, "locating".to_string())?;
        let mut movements: Vec<StepMovement> = PROVIDERS
            .iter()
            .map(|p| {
                StepMovement::to(
                    &LocateAddress,
                    LookupInput {
                        incident_number: input.incident_number.clone(),
                        address: input.address.clone(),
                        provider: p.to_string(),
                    },
                )
            })
            .collect();
        movements.push(StepMovement::to(&AwaitLocation, AwaitLocationInput { failures: 0 }));
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Asks one geocoding provider for the address and reports the answer; abandoned when another provider wins."
#[derive(Default)]
struct LocateAddress;

impl Step for LocateAddress {
    type Input = LookupInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let path = format!("/geocoding/{}/locate", input.provider);
        let body = json!({"address": input.address, "incident_number": input.incident_number});
        match call(context, "POST", &path, Some(body), Duration::from_secs(200))? {
            Outcome::Cancelled => Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => {
                let num = |k: &str| v.get(k).and_then(Value::as_f64);
                let (Some(latitude), Some(longitude)) = (num("latitude"), num("longitude")) else {
                    return Err(err("BadGeocodeResponse", v.to_string()));
                };
                let location = Location {
                    latitude,
                    longitude,
                    provider: input.provider.clone(),
                    formatted_address: v
                        .get("formatted_address")
                        .and_then(Value::as_str)
                        .unwrap_or(&input.address)
                        .to_string(),
                };
                LOOKUP_RESULTS.publish(
                    context,
                    LookupMessage { provider: input.provider, location: Some(location) },
                )?;
                Ok(StepDecision::dead_end())
            }
            Outcome::Response(status, v) => Err(err("GeocodeUnavailable", format!("{status} {v}"))),
        }
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(240))
            .heartbeat_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_attempts(4)
                    .total_duration(Duration::from_secs(20 * 60)),
            )
            .on_execute_failure_proceed_to(&LocateFailed)
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Gives up on a geocoding provider that kept failing and tells the waiting Step."
#[derive(Default)]
struct LocateFailed;

impl Step for LocateFailed {
    type Input = LookupInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        LOOKUP_RESULTS.publish(context, LookupMessage { provider: input.provider, location: None })?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Takes the first location returned, ends the other lookups, or fails when all providers gave up."
#[derive(Default)]
struct AwaitLocation;

impl Step for AwaitLocation {
    type Input = AwaitLocationInput;

    fn wait_for(&self, _c: &mut Context, _i: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(LOOKUP_RESULTS.at_least(1)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let messages = LOOKUP_RESULTS.condition_results(context)?;
        let incident = INCIDENT_NUMBER.get(context)?.unwrap_or_default();
        if let Some(location) = messages.iter().find_map(|m| m.location.clone()) {
            LOCATION.set(context, location.clone())?;
            STATUS.set(context, "requesting-crews".to_string())?;
            return Ok(StepDecision::go_to(
                &FindStations,
                FindStationsInput {
                    incident_number: incident,
                    latitude: location.latitude,
                    longitude: location.longitude,
                },
            )
            .cancel_step(&LocateAddress));
        }
        let failures = input.failures + messages.len();
        if failures >= PROVIDERS.len() {
            STATUS.set(context, "failed: address could not be located".to_string())?;
            return Ok(StepDecision::force_fail("no geocoding provider could locate the address"));
        }
        Ok(StepDecision::go_to(&AwaitLocation, AwaitLocationInput { failures }))
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Gets the five nearest stations and asks each for a crew in parallel."
#[derive(Default)]
struct FindStations;

impl Step for FindStations {
    type Input = FindStationsInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let path = format!(
            "/stations/nearest?latitude={}&longitude={}",
            input.latitude, input.longitude
        );
        let v = match call(context, "GET", &path, None, Duration::from_secs(30))? {
            Outcome::Cancelled => return Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => v,
            Outcome::Response(s, v) => return Err(err("StationDirectory", format!("{s} {v}"))),
        };
        let mut stations: Vec<String> = v["stations"]
            .as_array()
            .map(|a| a.iter().filter_map(|s| s["station_id"].as_str().map(String::from)).collect())
            .unwrap_or_default();
        stations.truncate(5);
        if stations.is_empty() {
            return Err(err("NoStations", "station directory returned no stations"));
        }
        let mut movements: Vec<StepMovement> = stations
            .iter()
            .map(|s| {
                StepMovement::to(
                    &RequestCrew,
                    CrewRequestInput {
                        incident_number: input.incident_number.clone(),
                        station_id: s.clone(),
                        latitude: input.latitude,
                        longitude: input.longitude,
                    },
                )
            })
            .collect();
        movements.push(StepMovement::to(
            &AwaitCrews,
            AwaitCrewsInput {
                incident_number: input.incident_number,
                latitude: input.latitude,
                longitude: input.longitude,
                expected: stations.len(),
                offers: vec![],
                failures: 0,
            },
        ));
        Ok(StepDecision::go_to_many(movements))
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_retry(
            RetryPolicy::new().maximum_attempts(5).total_duration(Duration::from_secs(10 * 60)),
        )
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Asks one station for a crew; the open request is withdrawn when the Step is canceled."
#[derive(Default)]
struct RequestCrew;

impl Step for RequestCrew {
    type Input = CrewRequestInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let path = format!("/rostering/stations/{}/crew-requests", input.station_id);
        let body = json!({
            "incident_number": input.incident_number,
            "latitude": input.latitude,
            "longitude": input.longitude,
        });
        match call(context, "POST", &path, Some(body), Duration::from_secs(330))? {
            Outcome::Cancelled => Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => {
                let (Some(crew_id), Some(minutes)) =
                    (v["crew_id"].as_str(), v["arrival_estimate_minutes"].as_i64())
                else {
                    return Err(err("BadCrewResponse", v.to_string()));
                };
                CREW_ANSWERS.publish(
                    context,
                    CrewMessage {
                        station_id: input.station_id.clone(),
                        offer: Some(CrewOffer {
                            station_id: input.station_id,
                            crew_id: crew_id.to_string(),
                            arrival_estimate_minutes: minutes,
                        }),
                    },
                )?;
                Ok(StepDecision::dead_end())
            }
            Outcome::Response(s, v) => Err(err("CrewRequest", format!("{s} {v}"))),
        }
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(360))
            .heartbeat_timeout(Duration::from_secs(120))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_attempts(3)
                    .total_duration(Duration::from_secs(20 * 60)),
            )
            .on_execute_failure_proceed_to(&CrewRequestFailed)
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Records that a station could not be asked, so the waiting Step stops counting on it."
#[derive(Default)]
struct CrewRequestFailed;

impl Step for CrewRequestFailed {
    type Input = CrewRequestInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        CREW_ANSWERS.publish(context, CrewMessage { station_id: input.station_id, offer: None })?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Collects crew answers; at the second one it withdraws the other requests and dispatches both crews."
#[derive(Default)]
struct AwaitCrews;

impl Step for AwaitCrews {
    type Input = AwaitCrewsInput;

    fn wait_for(&self, _c: &mut Context, _i: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(CREW_ANSWERS.at_least(1)))
    }

    fn execute(&self, context: &mut Context, mut input: Self::Input) -> HandlerResult<StepDecision> {
        for message in CREW_ANSWERS.condition_results(context)? {
            match message.offer {
                Some(offer) => {
                    if !input.offers.iter().any(|o| o.station_id == offer.station_id) {
                        input.offers.push(offer);
                    }
                }
                None => input.failures += 1,
            }
        }
        CREW_OFFERS.set(context, input.offers.clone())?;
        let done = input.offers.len() >= CREWS_NEEDED;
        // Nobody else can still answer: dispatch whatever we have.
        let exhausted = input.offers.len() + input.failures >= input.expected;
        if done || (exhausted && !input.offers.is_empty()) {
            let chosen: Vec<CrewOffer> = input.offers.iter().take(CREWS_NEEDED).cloned().collect();
            STATUS.set(context, "dispatching".to_string())?;
            let movements = chosen.into_iter().map(|offer| {
                StepMovement::to(
                    &DispatchCrew,
                    DispatchInput {
                        incident_number: input.incident_number.clone(),
                        latitude: input.latitude,
                        longitude: input.longitude,
                        offer,
                    },
                )
            });
            // Withdraw every other crew request at once.
            return Ok(StepDecision::go_to_many(movements).cancel_step(&RequestCrew));
        }
        if exhausted {
            STATUS.set(context, "failed: no crew available".to_string())?;
            return Ok(StepDecision::force_fail("no station provided a crew"));
        }
        Ok(StepDecision::go_to(&AwaitCrews, input))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatches one crew with a reference derived from incident and crew, so repeats are dropped."
#[derive(Default)]
struct DispatchCrew;

impl Step for DispatchCrew {
    type Input = DispatchInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let offer = &input.offer;
        // Stable across retries, overlapping attempts and time travel.
        let reference = format!("dispatch-{}-{}", input.incident_number, offer.crew_id);
        let body = json!({
            "reference": reference,
            "incident_number": input.incident_number,
            "station_id": offer.station_id,
            "crew_id": offer.crew_id,
            "latitude": input.latitude,
            "longitude": input.longitude,
        });
        match call(context, "POST", "/dispatch/crews", Some(body), Duration::from_secs(60))? {
            Outcome::Cancelled => Ok(StepDecision::dead_end()),
            Outcome::Response(200, v) => {
                let number = v["dispatch_number"].as_str().unwrap_or_default().to_string();
                DISPATCHES.set(
                    context,
                    &offer.crew_id,
                    DispatchRecord {
                        station_id: offer.station_id.clone(),
                        crew_id: offer.crew_id.clone(),
                        arrival_estimate_minutes: offer.arrival_estimate_minutes,
                        status: "dispatched".into(),
                        dispatch_number: Some(number),
                    },
                )?;
                Ok(StepDecision::graceful_complete(offer.crew_id.clone()))
            }
            // 504 (applied, reply lost) and others: retry with the same reference;
            // the service returns the original result.
            Outcome::Response(s, v) => Err(err("DispatchService", format!("{s} {v}"))),
        }
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(90))
            .heartbeat_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_attempts(12)
                    .total_duration(Duration::from_secs(30 * 60)),
            )
            .on_execute_failure_proceed_to(&DispatchUnconfirmed)
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Marks a crew whose dispatch could not be confirmed so dispatchers can follow up by hand."
#[derive(Default)]
struct DispatchUnconfirmed;

impl Step for DispatchUnconfirmed {
    type Input = DispatchInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        DISPATCHES.set(
            context,
            &input.offer.crew_id,
            DispatchRecord {
                station_id: input.offer.station_id.clone(),
                crew_id: input.offer.crew_id.clone(),
                arrival_estimate_minutes: input.offer.arrival_estimate_minutes,
                status: "dispatch-unconfirmed".into(),
                dispatch_number: None,
            },
        )?;
        Ok(StepDecision::graceful_complete(input.offer.crew_id))
    }
}
