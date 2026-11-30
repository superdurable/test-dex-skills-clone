//! One durable run per incident: locate the address with three racing
//! geocoding providers, ask the five nearest stations for a crew, dispatch the
//! first two crews that answer, and withdraw every other request.

use std::sync::LazyLock;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, FlowTimeoutHandler, HandlerError, HandlerResult,
    PersistenceSchema, RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services::{
    CrewOffer, Location, NEAREST_STATION_COUNT, PROVIDERS, Services, Station, nearest_stations,
};

/// Business time limit for the whole incident (a safety net, not a rule).
pub const INCIDENT_TIMEOUT: Duration = Duration::from_secs(2 * 3600);
const POLL_INTERVAL: Duration = Duration::from_secs(1);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(60);
/// One provider or station attempt may wait this long for an answer.
const ANSWER_WAIT: Duration = Duration::from_secs(10 * 60);

// ---- durable state -------------------------------------------------------

pub static INCIDENT_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("incident-status"));
pub static INCIDENT_ADDRESS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("incident-address"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static LOCATION_PROVIDER: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("location-provider"));
pub static FAILED_PROVIDERS: LazyLock<Attribute<Vec<String>>> =
    LazyLock::new(|| Attribute::new("failed-providers"));
pub static CANDIDATE_STATIONS: LazyLock<Attribute<Vec<Station>>> =
    LazyLock::new(|| Attribute::new("candidate-stations"));
pub static DISPATCHED_CREWS: LazyLock<Attribute<Vec<DispatchedCrew>>> =
    LazyLock::new(|| Attribute::new("dispatched-crews"));
/// Station answers in arrival order. Only the first two are ever consumed.
pub static CREW_ANSWERS: LazyLock<Channel<CrewOffer>> =
    LazyLock::new(|| Channel::new("crew-answers"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IncidentRequest {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct DispatchedCrew {
    pub station_id: String,
    pub crew_id: String,
    pub eta_minutes: u32,
    /// The reference the dispatch service deduplicates on.
    pub dispatch_reference: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct GeocodeTask {
    pub address: String,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct GeocodeResult {
    pub provider: String,
    pub location: Location,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewTask {
    pub station: Station,
}

fn request_key(context: &Context, provider: &str) -> String {
    format!("{}-geocode-{provider}", context.flow_id())
}

fn crew_reference(context: &Context, station_id: &str) -> String {
    format!("{}-crew-{station_id}", context.flow_id())
}

fn dispatch_reference(context: &Context, station_id: &str) -> String {
    format!("{}-dispatch-{station_id}", context.flow_id())
}

// ---- the Flow ------------------------------------------------------------

pub struct IncidentDispatchFlow {
    services: Services,
    start_locating: StartLocating,
    geocode_with_provider: GeocodeWithProvider,
    give_up_provider: GiveUpProvider,
    select_stations: SelectStations,
    request_crew: RequestCrew,
    abandon_station: AbandonStation,
    collect_answers: CollectAnswers,
    dispatch_crews: DispatchCrews,
    record_dispatch_failure: RecordDispatchFailure,
}

impl IncidentDispatchFlow {
    pub fn new(services: Services) -> Self {
        Self {
            start_locating: StartLocating::new(),
            geocode_with_provider: GeocodeWithProvider::new(services.clone()),
            give_up_provider: GiveUpProvider::new(services.clone()),
            select_stations: SelectStations::new(),
            request_crew: RequestCrew::new(services.clone()),
            abandon_station: AbandonStation::new(services.clone()),
            collect_answers: CollectAnswers::new(services.clone()),
            dispatch_crews: DispatchCrews::new(services.clone()),
            record_dispatch_failure: RecordDispatchFailure,
            services,
        }
    }

    /// The Flow timeout ends an incident that never gathered two crews.
    /// It withdraws every station request so no crew stays blocked.
    fn handle_timeout(&self, context: &mut Context) -> HandlerResult<StepDecision> {
        for station in CANDIDATE_STATIONS.get(context)?.unwrap_or_default() {
            let reference = crew_reference(context, &station.id);
            self.services.roster.withdraw(&station.id, &reference);
        }
        for provider in PROVIDERS {
            let key = request_key(context, provider);
            self.services.geocoding.close(provider, &key);
        }
        INCIDENT_STATUS.set(context, "timed-out: no dispatch".to_string())?;
        Ok(StepDecision::force_fail("incident timed out before two crews were dispatched"))
    }
}

impl Flow for IncidentDispatchFlow {
    type StartInput = IncidentRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_locating)
            .and(&self.geocode_with_provider)
            .and(&self.give_up_provider)
            .and(&self.select_stations)
            .and(&self.request_crew)
            .and(&self.abandon_station)
            .and(&self.collect_answers)
            .and(&self.dispatch_crews)
            .and(&self.record_dispatch_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT_STATUS)
            .attribute(&INCIDENT_ADDRESS)
            .attribute(&LOCATION)
            .attribute(&LOCATION_PROVIDER)
            .attribute(&FAILED_PROVIDERS)
            .attribute(&CANDIDATE_STATIONS)
            .attribute(&DISPATCHED_CREWS)
            .channel(&CREW_ANSWERS)
    }

    fn timeout_handler(&self) -> Option<FlowTimeoutHandler<Self>> {
        Some(Self::handle_timeout)
    }
}

// ---- locating ------------------------------------------------------------

struct StartLocating;

impl StartLocating {
    fn new() -> Self {
        Self
    }
}

impl Step for StartLocating {
    type Input = IncidentRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        INCIDENT_ADDRESS.set(context, request.address.clone())?;
        INCIDENT_STATUS.set(context, "locating".to_string())?;
        let geocode = GeocodeWithProvider::placeholder();
        Ok(StepDecision::go_to_many(PROVIDERS.iter().map(|provider| {
            StepMovement::to(
                &geocode,
                GeocodeTask {
                    address: request.address.clone(),
                    provider: (*provider).to_string(),
                },
            )
        })))
    }
}

/// One racing lookup against one provider. The request is billed while open,
/// so every exit path closes it.
struct GeocodeWithProvider {
    services: Option<Services>,
}

impl GeocodeWithProvider {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    /// A value used only to name the Step type in decisions.
    fn placeholder() -> Self {
        Self { services: None }
    }

    fn lookup(
        &self,
        context: &mut Context,
        task: &GeocodeTask,
        key: &str,
    ) -> HandlerResult<Option<Location>> {
        let Some(services) = &self.services else {
            return Err(HandlerError::new("NotWired", "geocoding services are missing"));
        };
        let geocoding = &services.geocoding;
        geocoding
            .open(&task.provider, key, &task.address)
            .map_err(HandlerError::from_error)?;
        loop {
            if context.is_cancelled() {
                return Ok(None);
            }
            if let Some(location) = geocoding
                .poll(&task.provider, key)
                .map_err(HandlerError::from_error)?
            {
                return Ok(Some(location));
            }
            context.record_heartbeat()?;
            thread::sleep(POLL_INTERVAL);
        }
    }
}

impl Step for GeocodeWithProvider {
    type Input = GeocodeTask;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(ANSWER_WAIT)
            .heartbeat_timeout(HEARTBEAT_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .backoff_coefficient(2.0)
                    .maximum_attempts(3)
                    .total_duration(3 * ANSWER_WAIT),
            )
            .on_execute_failure_proceed_to(&GiveUpProvider::placeholder())
    }

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        let key = request_key(context, &task.provider);
        let outcome = self.lookup(context, &task, &key);
        // End the billed request on every path: found, cancelled, or failed.
        if let Some(services) = &self.services {
            services.geocoding.close(&task.provider, &key);
        }
        match outcome? {
            None => Ok(StepDecision::dead_end()),
            Some(location) => {
                let accept = SelectStations::new();
                // The first location wins: end the other lookups right away.
                Ok(StepDecision::go_to(
                    &accept,
                    GeocodeResult { provider: task.provider, location },
                )
                .cancel_sibling_step(self))
            }
        }
    }
}

/// A provider that keeps failing is given up on; the others still count.
/// Only when all three have failed is the address unlocatable.
struct GiveUpProvider {
    services: Option<Services>,
}

impl GiveUpProvider {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    fn placeholder() -> Self {
        Self { services: None }
    }
}

impl Step for GiveUpProvider {
    type Input = GeocodeTask;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(FAILED_PROVIDERS.lock())
    }

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(services) = &self.services {
            // The failed attempt may have left the request open.
            let key = request_key(context, &task.provider);
            services.geocoding.close(&task.provider, &key);
        }
        let mut failed = FAILED_PROVIDERS.get(context)?.unwrap_or_default();
        if !failed.contains(&task.provider) {
            failed.push(task.provider);
        }
        let all_failed = PROVIDERS.iter().all(|p| failed.iter().any(|f| f == p));
        FAILED_PROVIDERS.set(context, failed)?;
        if all_failed {
            INCIDENT_STATUS.set(context, "address-not-located".to_string())?;
            return Ok(StepDecision::force_fail("all geocoding providers failed"));
        }
        Ok(StepDecision::dead_end())
    }
}

// ---- asking stations -----------------------------------------------------

/// Accepts the first location, picks the five nearest stations, and starts one
/// request per station together with the collector that waits for two answers.
struct SelectStations;

impl SelectStations {
    fn new() -> Self {
        Self
    }
}

impl Step for SelectStations {
    type Input = GeocodeResult;

    fn options(&self) -> StepOptions<Self::Input> {
        // Two providers answering at the same moment: only one may win.
        StepOptions::new().execute_lock(LOCATION.lock())
    }

    fn execute(&self, context: &mut Context, result: Self::Input) -> HandlerResult<StepDecision> {
        if LOCATION.get(context)?.is_some() {
            return Ok(StepDecision::dead_end());
        }
        let stations = nearest_stations(&result.location, NEAREST_STATION_COUNT);
        LOCATION.set(context, result.location)?;
        LOCATION_PROVIDER.set(context, result.provider)?;
        CANDIDATE_STATIONS.set(context, stations.clone())?;
        INCIDENT_STATUS.set(context, "awaiting-crews".to_string())?;

        let request = RequestCrew::placeholder();
        let collector = CollectAnswers::placeholder();
        let requests = stations
            .into_iter()
            .map(|station| StepMovement::to(&request, CrewTask { station }));
        let all = requests.chain(std::iter::once(StepMovement::to(&collector, ())));
        Ok(StepDecision::go_to_many(all))
    }
}

/// Asks one station for a crew and publishes its answer.
struct RequestCrew {
    services: Option<Services>,
}

impl RequestCrew {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    fn placeholder() -> Self {
        Self { services: None }
    }
}

impl Step for RequestCrew {
    type Input = CrewTask;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(ANSWER_WAIT)
            .heartbeat_timeout(HEARTBEAT_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_attempts(3)
                    .total_duration(3 * ANSWER_WAIT),
            )
            .on_execute_failure_proceed_to(&AbandonStation::placeholder())
    }

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        let Some(services) = &self.services else {
            return Err(HandlerError::new("NotWired", "roster is missing"));
        };
        let station_id = task.station.id;
        let reference = crew_reference(context, &station_id);
        services
            .roster
            .request_crew(&station_id, &reference)
            .map_err(HandlerError::from_error)?;
        loop {
            if context.is_cancelled() {
                // Two crews are already chosen: release this station's crew.
                services.roster.withdraw(&station_id, &reference);
                return Ok(StepDecision::dead_end());
            }
            if let Some(offer) = services
                .roster
                .poll_crew(&station_id, &reference)
                .map_err(HandlerError::from_error)?
            {
                CREW_ANSWERS.publish(context, offer)?;
                return Ok(StepDecision::dead_end());
            }
            context.record_heartbeat()?;
            thread::sleep(POLL_INTERVAL);
        }
    }
}

/// A station whose system keeps failing is left out; the others still count.
struct AbandonStation {
    services: Option<Services>,
}

impl AbandonStation {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    fn placeholder() -> Self {
        Self { services: None }
    }
}

impl Step for AbandonStation {
    type Input = CrewTask;

    fn execute(&self, context: &mut Context, task: Self::Input) -> HandlerResult<StepDecision> {
        if let Some(services) = &self.services {
            let reference = crew_reference(context, &task.station.id);
            services.roster.withdraw(&task.station.id, &reference);
        }
        Ok(StepDecision::dead_end())
    }
}

/// Waits for exactly two answers. Withdraws every other station at once and
/// cancels the pending requests. Answers that arrive later are never read.
struct CollectAnswers {
    services: Option<Services>,
}

impl CollectAnswers {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    fn placeholder() -> Self {
        Self { services: None }
    }
}

impl Step for CollectAnswers {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_retry(RetryPolicy::new().maximum_attempts(5))
    }

    fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(CREW_ANSWERS.for_n(2)))
    }

    fn execute(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
        let offers = CREW_ANSWERS.condition_results(context)?;
        let stations = CANDIDATE_STATIONS.get(context)?.unwrap_or_default();
        if let Some(services) = &self.services {
            for station in stations
                .iter()
                .filter(|s| !offers.iter().any(|o| o.station_id == s.id))
            {
                let reference = crew_reference(context, &station.id);
                services.roster.withdraw(&station.id, &reference);
            }
        }
        INCIDENT_STATUS.set(context, "dispatching".to_string())?;
        let dispatch = DispatchCrews::placeholder();
        Ok(StepDecision::go_to(&dispatch, offers).cancel_step(&RequestCrew::placeholder()))
    }
}

// ---- dispatching ---------------------------------------------------------

/// Dispatches both crews. Each dispatch carries a reference derived from the
/// Flow ID and the station, so a retry after a timeout is dropped by the
/// dispatch service and a crew is never dispatched twice.
struct DispatchCrews {
    services: Option<Services>,
}

impl DispatchCrews {
    fn new(services: Services) -> Self {
        Self { services: Some(services) }
    }

    fn placeholder() -> Self {
        Self { services: None }
    }
}

impl Step for DispatchCrews {
    type Input = Vec<CrewOffer>;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(30))
                    .maximum_attempts(8)
                    .total_duration(Duration::from_secs(10 * 60)),
            )
            .on_execute_failure_proceed_to(&RecordDispatchFailure)
    }

    fn execute(&self, context: &mut Context, offers: Self::Input) -> HandlerResult<StepDecision> {
        let Some(services) = &self.services else {
            return Err(HandlerError::new("NotWired", "dispatch service is missing"));
        };
        let mut crews = Vec::new();
        for offer in &offers {
            let reference = dispatch_reference(context, &offer.station_id);
            services
                .dispatch
                .dispatch(&reference, offer)
                .map_err(HandlerError::from_error)?;
            crews.push(DispatchedCrew {
                station_id: offer.station_id.clone(),
                crew_id: offer.crew_id.clone(),
                eta_minutes: offer.eta_minutes,
                dispatch_reference: reference,
            });
        }
        DISPATCHED_CREWS.set(context, crews.clone())?;
        INCIDENT_STATUS.set(context, "dispatched".to_string())?;
        Ok(StepDecision::force_complete(crews))
    }
}

/// Dispatch retries ran out. Repeating the dispatch by hand with the same
/// references stays safe, so the dispatcher sees them in the status.
struct RecordDispatchFailure;

impl Step for RecordDispatchFailure {
    type Input = Vec<CrewOffer>;

    fn execute(&self, context: &mut Context, offers: Self::Input) -> HandlerResult<StepDecision> {
        let references: Vec<String> = offers
            .iter()
            .map(|o| dispatch_reference(context, &o.station_id))
            .collect();
        INCIDENT_STATUS.set(
            context,
            format!("dispatch-failed: verify references {}", references.join(", ")),
        )?;
        Ok(StepDecision::force_fail("dispatch service did not confirm the crews"))
    }
}
