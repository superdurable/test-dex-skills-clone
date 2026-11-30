//! One Flow run per incident: locate the address, ask the five nearest stations for a crew,
//! dispatch the first two crews that answer, and free the rest.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use std::thread;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy, Rpc,
    RpcList, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};

use crate::domain::*;
use crate::services::{GeocodingProvider, Services};

const STATION_COUNT: usize = 5;
const CREWS_NEEDED: usize = 2;
const PROVIDER_COUNT: usize = 3;
/// Pause between short polls of an open provider request. Operational pacing, not business time.
const POLL_INTERVAL: Duration = Duration::from_secs(1);
/// Providers and stations answer within seconds to minutes.
const ANSWER_LIMIT: Duration = Duration::from_secs(10 * 60);

/// The incident as reported by the call taker.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Incident {
    pub number: String,
    /// Caller's address, free text.
    pub address: String,
}

// ---- Durable state ------------------------------------------------------------------------

pub static INCIDENT: LazyLock<Attribute<Incident>> = LazyLock::new(|| Attribute::new("incident"));
pub static STATUS: LazyLock<Attribute<IncidentStatus>> = LazyLock::new(|| Attribute::new("incident-status"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static LOCATION_PROVIDER: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("location-provider"));
pub static FAILED_PROVIDERS: LazyLock<Attribute<Vec<String>>> = LazyLock::new(|| Attribute::new("failed-providers"));
pub static NEAREST_STATIONS: LazyLock<Attribute<Vec<Station>>> = LazyLock::new(|| Attribute::new("nearest-stations"));
pub static CREW_OUTCOMES: LazyLock<Attribute<Vec<StationOutcome>>> = LazyLock::new(|| Attribute::new("crew-outcomes"));
pub static DISPATCHED_CREWS: LazyLock<Attribute<Vec<DispatchedCrew>>> = LazyLock::new(|| Attribute::new("dispatched-crews"));
pub static UNWITHDRAWN_STATIONS: LazyLock<Attribute<Vec<Station>>> = LazyLock::new(|| Attribute::new("unwithdrawn-stations"));

static LOCATION_OUTCOMES: LazyLock<Channel<LocationOutcome>> = LazyLock::new(|| Channel::new("location-outcomes"));
static STATION_OUTCOMES: LazyLock<Channel<StationOutcome>> = LazyLock::new(|| Channel::new("station-outcomes"));
static DISPATCH_RETRIES: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("dispatch-retries"));

pub const RETRY_DISPATCH: Rpc<(), ()> = Rpc::new("RetryDispatch");

// ---- Helpers ------------------------------------------------------------------------------

fn lookup_key(flow_id: &str, provider: &str) -> String {
    format!("{flow_id}:geocode:{provider}")
}
fn crew_request_key(flow_id: &str, station: &Station) -> String {
    format!("{flow_id}:crew:{}", station.id)
}
fn dispatch_reference(flow_id: &str, crew_id: &str) -> String {
    format!("dispatch:{flow_id}:{crew_id}")
}

fn retry_policy() -> RetryPolicy {
    RetryPolicy::new()
        .initial_interval(Duration::from_secs(1))
        .backoff_coefficient(2.0)
        .maximum_interval(Duration::from_secs(10))
        .maximum_attempts(3)
        // three near-full attempts plus backoff
        .total_duration(3 * ANSWER_LIMIT + Duration::from_secs(5 * 60))
}

fn limited_wait_options<I: dex_sdk::Value>() -> StepOptions<I> {
    StepOptions::new()
        .execute_method_timeout(ANSWER_LIMIT)
        .heartbeat_timeout(Duration::from_secs(60))
        .execute_retry(retry_policy())
}

// ---- The Flow -----------------------------------------------------------------------------

pub struct EmergencyDispatchFlow {
    open_lookups: OpenLookups,
    atlas: AtlasLookup,
    meridian: MeridianLookup,
    compass: CompassLookup,
    provider_gave_up: ProviderGaveUp,
    await_location: AwaitLocation,
    find_nearest_stations: FindNearestStations,
    request_station_crew: RequestStationCrew,
    station_unreachable: StationUnreachable,
    await_crew_answers: AwaitCrewAnswers,
    dispatch_crews: DispatchCrews,
    dispatch_needs_attention: DispatchNeedsAttention,
    withdraw_station_requests: WithdrawStationRequests,
    withdrawal_failed: WithdrawalFailed,
}

impl EmergencyDispatchFlow {
    pub fn new(services: Services) -> Self {
        Self {
            open_lookups: OpenLookups { services: services.clone() },
            atlas: AtlasLookup::new(&services),
            meridian: MeridianLookup::new(&services),
            compass: CompassLookup::new(&services),
            provider_gave_up: ProviderGaveUp,
            await_location: AwaitLocation { services: services.clone() },
            find_nearest_stations: FindNearestStations { services: services.clone() },
            request_station_crew: RequestStationCrew { services: services.clone() },
            station_unreachable: StationUnreachable,
            await_crew_answers: AwaitCrewAnswers { services: services.clone() },
            dispatch_crews: DispatchCrews { services: services.clone() },
            dispatch_needs_attention: DispatchNeedsAttention { services: services.clone() },
            withdraw_station_requests: WithdrawStationRequests { services },
            withdrawal_failed: WithdrawalFailed,
        }
    }

    fn retry_dispatch(&self, context: &mut Context) -> HandlerResult<()> {
        if STATUS.get(context)? != Some(IncidentStatus::DispatchNeedsAttention) {
            return Err(HandlerError::new("DispatchNotWaitingForRetry", "no dispatch is waiting for a retry"));
        }
        DISPATCH_RETRIES.publish(context, ())
    }
}

impl Flow for EmergencyDispatchFlow {
    type StartInput = Incident;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lookups)
            .and(&self.atlas)
            .and(&self.meridian)
            .and(&self.compass)
            .and(&self.provider_gave_up)
            .and(&self.await_location)
            .and(&self.find_nearest_stations)
            .and(&self.request_station_crew)
            .and(&self.station_unreachable)
            .and(&self.await_crew_answers)
            .and(&self.dispatch_crews)
            .and(&self.dispatch_needs_attention)
            .and(&self.withdraw_station_requests)
            .and(&self.withdrawal_failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT)
            .attribute(&STATUS)
            .attribute(&LOCATION)
            .attribute(&LOCATION_PROVIDER)
            .attribute(&FAILED_PROVIDERS)
            .attribute(&NEAREST_STATIONS)
            .attribute(&CREW_OUTCOMES)
            .attribute(&DISPATCHED_CREWS)
            .attribute(&UNWITHDRAWN_STATIONS)
            .channel(&LOCATION_OUTCOMES)
            .channel(&STATION_OUTCOMES)
            .channel(&DISPATCH_RETRIES)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(RETRY_DISPATCH, Self::retry_dispatch)
    }
}

// ---- Locate the address -------------------------------------------------------------------

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Open one geocoding lookup per provider and start waiting for the first location."
struct OpenLookups {
    services: Services,
}

impl Step for OpenLookups {
    type Input = Incident;

    fn execute(&self, context: &mut Context, incident: Incident) -> HandlerResult<StepDecision> {
        INCIDENT.set(context, incident.clone())?;
        STATUS.set(context, IncidentStatus::Locating)?;
        let request = |provider: &str| LookupRequest { incident: incident.clone(), provider: provider.to_string() };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&AtlasLookup::new(&self.services), request("atlas")),
            StepMovement::to(&MeridianLookup::new(&self.services), request("meridian")),
            StepMovement::to(&CompassLookup::new(&self.services), request("compass")),
            StepMovement::to(&AwaitLocation { services: self.services.clone() }, incident),
        ]))
    }
}

/// Keeps one provider request open until it answers, fails, or is canceled because another
/// provider won. The request is always closed so the provider stops billing.
fn attempt_lookup(
    provider: &dyn GeocodingProvider,
    context: &mut Context,
    request: &LookupRequest,
) -> HandlerResult<()> {
    let key = lookup_key(context.flow_id(), provider.name());
    provider.open(&key, &request.incident.address).map_err(HandlerError::from_error)?;
    let mut polls = 0;
    let outcome = loop {
        if context.is_cancelled() {
            break Ok(None);
        }
        match provider.poll(&key, polls) {
            Ok(Some(location)) => break Ok(Some(location)),
            Ok(None) => {}
            Err(error) => break Err(error),
        }
        polls += 1;
        context.record_heartbeat()?;
        thread::sleep(POLL_INTERVAL);
    };
    // Ending the request is what stops the billing; do it before anything else.
    let closed = provider.close(&key);
    match outcome {
        Err(error) => Err(HandlerError::from_error(error)),
        Ok(None) => Ok(()),
        Ok(Some(location)) => {
            closed.map_err(HandlerError::from_error)?;
            LOCATION_OUTCOMES.publish(
                context,
                LocationOutcome::Found { provider: provider.name().to_string(), location },
            )
        }
    }
}

fn lookup_options() -> StepOptions<LookupRequest> {
    limited_wait_options().on_execute_failure_proceed_to(&ProviderGaveUp)
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Ask the Atlas geocoder for the address and report the first answer."
struct AtlasLookup {
    provider: std::sync::Arc<dyn GeocodingProvider>,
}
impl AtlasLookup {
    fn new(services: &Services) -> Self {
        Self { provider: services.atlas.clone() }
    }
}
impl Step for AtlasLookup {
    type Input = LookupRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        lookup_options()
    }
    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        attempt_lookup(self.provider.as_ref(), context, &request)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Ask the Meridian geocoder for the address and report the first answer."
struct MeridianLookup {
    provider: std::sync::Arc<dyn GeocodingProvider>,
}
impl MeridianLookup {
    fn new(services: &Services) -> Self {
        Self { provider: services.meridian.clone() }
    }
}
impl Step for MeridianLookup {
    type Input = LookupRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        lookup_options()
    }
    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        attempt_lookup(self.provider.as_ref(), context, &request)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Ask the Compass geocoder for the address and report the first answer."
struct CompassLookup {
    provider: std::sync::Arc<dyn GeocodingProvider>,
}
impl CompassLookup {
    fn new(services: &Services) -> Self {
        Self { provider: services.compass.clone() }
    }
}
impl Step for CompassLookup {
    type Input = LookupRequest;
    fn options(&self) -> StepOptions<Self::Input> {
        lookup_options()
    }
    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        attempt_lookup(self.provider.as_ref(), context, &request)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Tell the location arbiter that a provider kept failing and is given up on."
struct ProviderGaveUp;

impl Step for ProviderGaveUp {
    type Input = LookupRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        LOCATION_OUTCOMES.publish(context, LocationOutcome::GaveUp { provider: request.provider })?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Use the first location returned, cancel the other lookups, and give up only when all providers failed."
struct AwaitLocation {
    services: Services,
}

impl Step for AwaitLocation {
    type Input = Incident;

    fn wait_for(&self, _context: &mut Context, _incident: Incident) -> HandlerResult<Wait> {
        Ok(Wait::until(LOCATION_OUTCOMES.at_least(1)))
    }

    fn execute(&self, context: &mut Context, incident: Incident) -> HandlerResult<StepDecision> {
        let mut failed = FAILED_PROVIDERS.get(context)?.unwrap_or_default();
        for outcome in LOCATION_OUTCOMES.condition_results(context)? {
            match outcome {
                LocationOutcome::Found { provider, location } => {
                    LOCATION.set(context, location.clone())?;
                    LOCATION_PROVIDER.set(context, provider)?;
                    STATUS.set(context, IncidentStatus::RequestingCrews)?;
                    // The first location wins. Canceling ends the other open lookups at once;
                    // any later outcome stays unread in the Channel.
                    return Ok(StepDecision::go_to(
                        &FindNearestStations { services: self.services.clone() },
                        LocatedIncident { incident, location },
                    )
                    .cancel_step(&AtlasLookup::new(&self.services))
                    .cancel_step(&MeridianLookup::new(&self.services))
                    .cancel_step(&CompassLookup::new(&self.services)));
                }
                LocationOutcome::GaveUp { provider } => {
                    if !failed.contains(&provider) {
                        failed.push(provider);
                    }
                }
            }
        }
        if failed.len() >= PROVIDER_COUNT {
            STATUS.set(context, IncidentStatus::LocationUnavailable)?;
            FAILED_PROVIDERS.set(context, failed)?;
            return Ok(StepDecision::force_fail("no geocoding provider could locate the address"));
        }
        FAILED_PROVIDERS.set(context, failed)?;
        Ok(StepDecision::go_to(&AwaitLocation { services: self.services.clone() }, incident))
    }
}

// ---- Ask the nearest stations -------------------------------------------------------------

// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Pick the five stations nearest to the location and ask each for a crew."
struct FindNearestStations {
    services: Services,
}

impl Step for FindNearestStations {
    type Input = LocatedIncident;

    fn execute(&self, context: &mut Context, located: LocatedIncident) -> HandlerResult<StepDecision> {
        let stations = self
            .services
            .roster
            .nearest_stations(&located.location, STATION_COUNT)
            .map_err(HandlerError::from_error)?;
        NEAREST_STATIONS.set(context, stations.clone())?;
        let mut movements: Vec<StepMovement> = stations
            .iter()
            .map(|station| {
                StepMovement::to(
                    &RequestStationCrew { services: self.services.clone() },
                    StationRequest { incident: located.incident.clone(), station: station.clone() },
                )
            })
            .collect();
        movements.push(StepMovement::to(
            &AwaitCrewAnswers { services: self.services.clone() },
            CrewSearch { incident: located.incident, location: located.location, stations },
        ));
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Hold a crew request open at one station until it answers, or withdraw it when canceled."
struct RequestStationCrew {
    services: Services,
}

impl Step for RequestStationCrew {
    type Input = StationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        limited_wait_options().on_execute_failure_proceed_to(&StationUnreachable)
    }

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let roster = &self.services.roster;
        let key = crew_request_key(context.flow_id(), &request.station);
        roster.request_crew(&key, &request.station).map_err(HandlerError::from_error)?;
        let mut polls = 0;
        loop {
            if context.is_cancelled() {
                // Two crews are already chosen: release this station's crew.
                roster.withdraw(&key).map_err(HandlerError::from_error)?;
                return Ok(StepDecision::dead_end());
            }
            if let Some(answer) =
                roster.poll_crew(&key, &request.station, polls).map_err(HandlerError::from_error)?
            {
                STATION_OUTCOMES.publish(context, StationOutcome::Answered { station: request.station, answer })?;
                return Ok(StepDecision::dead_end());
            }
            polls += 1;
            context.record_heartbeat()?;
            thread::sleep(POLL_INTERVAL);
        }
    }
}

// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Report that a station's rostering system could not be reached."
struct StationUnreachable;

impl Step for StationUnreachable {
    type Input = StationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        STATION_OUTCOMES.publish(context, StationOutcome::Unreachable { station: request.station })?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Take the first two crew answers, cancel the other requests, and hand off to dispatch and withdrawal."
struct AwaitCrewAnswers {
    services: Services,
}

impl Step for AwaitCrewAnswers {
    type Input = CrewSearch;

    fn wait_for(&self, _context: &mut Context, _search: CrewSearch) -> HandlerResult<Wait> {
        Ok(Wait::until(STATION_OUTCOMES.at_least(1)))
    }

    fn execute(&self, context: &mut Context, search: CrewSearch) -> HandlerResult<StepDecision> {
        let mut seen = CREW_OUTCOMES.get(context)?.unwrap_or_default();
        for outcome in STATION_OUTCOMES.condition_results(context)? {
            seen.push(outcome);
        }
        // Answers from earlier rounds count too.
        let mut answered: Vec<CrewAssignment> = seen
            .iter()
            .filter_map(|o| match o {
                StationOutcome::Answered { station, answer } => {
                    Some(CrewAssignment { station: station.clone(), answer: answer.clone() })
                }
                _ => None,
            })
            .collect();
        CREW_OUTCOMES.set(context, seen.clone())?;

        if answered.len() >= CREWS_NEEDED {
            answered.truncate(CREWS_NEEDED);
            let others: Vec<Station> = search
                .stations
                .iter()
                .filter(|s| !answered.iter().any(|c| c.station.id == s.id))
                .cloned()
                .collect();
            STATUS.set(context, IncidentStatus::Dispatching)?;
            return Ok(StepDecision::go_to_many([
                StepMovement::to(
                    &DispatchCrews { services: self.services.clone() },
                    DispatchOrder { incident: search.incident, location: search.location, crews: answered },
                ),
                StepMovement::to(
                    &WithdrawStationRequests { services: self.services.clone() },
                    Withdrawal { stations: others },
                ),
            ])
            .cancel_step(&RequestStationCrew { services: self.services.clone() }));
        }
        let unreachable = seen.iter().filter(|o| matches!(o, StationOutcome::Unreachable { .. })).count();
        if search.stations.len() - unreachable < CREWS_NEEDED {
            STATUS.set(context, IncidentStatus::CrewsUnavailable)?;
            return Ok(StepDecision::force_fail("fewer than two stations can provide a crew")
                .cancel_step(&RequestStationCrew { services: self.services.clone() }));
        }
        Ok(StepDecision::go_to(&AwaitCrewAnswers { services: self.services.clone() }, search))
    }
}

// ---- Dispatch and release -----------------------------------------------------------------

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both chosen crews with stable references so a repeat never dispatches a crew twice."
struct DispatchCrews {
    services: Services,
}

impl Step for DispatchCrews {
    type Input = DispatchOrder;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(10))
                    .maximum_attempts(5)
                    .total_duration(Duration::from_secs(5 * 60)),
            )
            .on_execute_failure_proceed_to(&DispatchNeedsAttention { services: self.services.clone() })
    }

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        let mut dispatched = Vec::new();
        for assignment in &order.crews {
            // The reference depends only on the incident and the crew, never on the attempt.
            let reference = dispatch_reference(context.flow_id(), &assignment.answer.crew_id);
            self.services
                .dispatch
                .dispatch(&reference, &assignment.answer.crew_id, &order.incident.number, &order.location)
                .map_err(HandlerError::from_error)?;
            dispatched.push(DispatchedCrew {
                station: assignment.station.clone(),
                crew_id: assignment.answer.crew_id.clone(),
                arrival_estimate_minutes: assignment.answer.arrival_estimate_minutes,
                reference,
            });
        }
        DISPATCHED_CREWS.set(context, dispatched.clone())?;
        STATUS.set(context, IncidentStatus::Dispatched)?;
        Ok(StepDecision::graceful_complete(DispatchSummary { incident_number: order.incident.number, crews: dispatched }))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Wait for a dispatcher to retry after dispatching kept failing, then dispatch again with the same references."
struct DispatchNeedsAttention {
    services: Services,
}

impl Step for DispatchNeedsAttention {
    type Input = DispatchOrder;

    fn wait_for(&self, context: &mut Context, _order: DispatchOrder) -> HandlerResult<Wait> {
        STATUS.set(context, IncidentStatus::DispatchNeedsAttention)?;
        Ok(Wait::until(DISPATCH_RETRIES.for_one()))
    }

    fn execute(&self, context: &mut Context, order: DispatchOrder) -> HandlerResult<StepDecision> {
        STATUS.set(context, IncidentStatus::Dispatching)?;
        Ok(StepDecision::go_to(&DispatchCrews { services: self.services.clone() }, order))
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Withdraw the crew requests at every station that was not chosen so those crews stay free."
struct WithdrawStationRequests {
    services: Services,
}

impl Step for WithdrawStationRequests {
    type Input = Withdrawal;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(30))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(10))
                    .maximum_attempts(5)
                    .total_duration(Duration::from_secs(5 * 60)),
            )
            .on_execute_failure_proceed_to(&WithdrawalFailed)
    }

    fn execute(&self, context: &mut Context, withdrawal: Self::Input) -> HandlerResult<StepDecision> {
        for station in &withdrawal.stations {
            let key = crew_request_key(context.flow_id(), station);
            self.services.roster.withdraw(&key).map_err(HandlerError::from_error)?;
        }
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Record the stations whose crew requests could not be withdrawn so a dispatcher can free them."
struct WithdrawalFailed;

impl Step for WithdrawalFailed {
    type Input = Withdrawal;

    fn execute(&self, context: &mut Context, withdrawal: Self::Input) -> HandlerResult<StepDecision> {
        UNWITHDRAWN_STATIONS.set(context, withdrawal.stations)?;
        Ok(StepDecision::dead_end())
    }
}
