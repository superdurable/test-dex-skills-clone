use std::{collections::BTreeSet, sync::LazyLock, time::Duration};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Registry, RetryPolicy, SdkResult, Step, StepDecision, StepDurability,
    StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::services::{
    CREW_TIMEOUT, Crew, DispatchReceipt, LOOKUP_TIMEOUT, Location, QUICK_TIMEOUT, Services,
};

const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];
const STATION_COUNT: usize = 5;
const CREW_COUNT: usize = 2;
pub const CREW_SLOTS: [&str; CREW_COUNT] = ["1", "2"];

pub static INCIDENT: LazyLock<Attribute<Incident>> = LazyLock::new(|| Attribute::new("incident"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static SELECTION: LazyLock<Attribute<Vec<DispatchPlan>>> =
    LazyLock::new(|| Attribute::new("selected-crews"));
pub static DISPATCHES: LazyLock<AttributeMap<DispatchOutcome>> =
    LazyLock::new(|| AttributeMap::new("dispatch-outcomes"));

static LOCATIONS: LazyLock<Channel<Location>> = LazyLock::new(|| Channel::new("locations"));
static LOOKUP_FAILURES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("lookup-failures"));
static OFFERS: LazyLock<Channel<Crew>> = LazyLock::new(|| Channel::new("crew-offers"));
static ROSTER_FAILURES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("roster-failures"));
static DISPATCH_RESULTS: LazyLock<Channel<bool>> =
    LazyLock::new(|| Channel::new("dispatch-results"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Incident {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchPlan {
    pub slot: String,
    pub crew: Crew,
    pub reference: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DispatchOutcome {
    Confirmed { receipt: DispatchReceipt },
    Unconfirmed,
}

#[derive(Clone)]
pub struct AmbulanceDispatchFlow {
    plan_lookups: PlanLookups,
    lookup_address: LookupAddress,
    select_location: SelectLocation,
    find_stations: FindStations,
    request_crew: RequestCrew,
    select_crews: SelectCrews,
    dispatch_crew: DispatchCrew,
}

impl AmbulanceDispatchFlow {
    pub fn new(services: Services) -> Self {
        let lookup_address = LookupAddress(services.clone());
        let request_crew = RequestCrew(services.clone());
        let dispatch_crew = DispatchCrew(services.clone());
        let select_crews = SelectCrews {
            request_crew: request_crew.clone(),
            dispatch_crew: dispatch_crew.clone(),
        };
        let find_stations = FindStations {
            services,
            request_crew: request_crew.clone(),
            select_crews: select_crews.clone(),
        };
        let select_location = SelectLocation {
            lookup_address: lookup_address.clone(),
            find_stations: find_stations.clone(),
        };
        let plan_lookups = PlanLookups {
            lookup_address: lookup_address.clone(),
            select_location: select_location.clone(),
        };

        Self {
            plan_lookups,
            lookup_address,
            select_location,
            find_stations,
            request_crew,
            select_crews,
            dispatch_crew,
        }
    }
}

impl Flow for AmbulanceDispatchFlow {
    type StartInput = Incident;

    fn steps(&self) -> StepList<'_, Incident> {
        StepList::start(&self.plan_lookups)
            .and(&self.lookup_address)
            .and(&LookupExhausted)
            .and(&self.select_location)
            .and(&self.find_stations)
            .and(&self.request_crew)
            .and(&RosterExhausted)
            .and(&self.select_crews)
            .and(&self.dispatch_crew)
            .and(&DispatchUnconfirmed)
            .and(&FinishIncident)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT)
            .attribute(&LOCATION)
            .attribute(&SELECTION)
            .attribute_map(&DISPATCHES)
            .channel(&LOCATIONS)
            .channel(&LOOKUP_FAILURES)
            .channel(&OFFERS)
            .channel(&ROSTER_FAILURES)
            .channel(&DISPATCH_RESULTS)
    }
}

pub fn registry(flow: AmbulanceDispatchFlow) -> SdkResult<Registry> {
    Registry::new().register(flow)
}

fn bounded_io<Input: dex_sdk::Value>(timeout: Duration, attempts: u32) -> StepOptions<Input> {
    StepOptions::new()
        .execute_method_timeout(timeout + Duration::from_secs(10))
        .execute_retry(RetryPolicy::new().maximum_attempts(attempts))
}

fn incident(context: &Context) -> HandlerResult<Incident> {
    INCIDENT
        .get(context)?
        .ok_or_else(|| HandlerError::new("MissingIncident", "incident is missing"))
}

fn location(context: &Context) -> HandlerResult<Location> {
    LOCATION
        .get(context)?
        .ok_or_else(|| HandlerError::new("MissingLocation", "location is missing"))
}

pub fn flow_id(incident_number: &str) -> String {
    format!("ambulance-{:x}", Sha256::digest(incident_number.as_bytes()))
}

fn dispatch_reference(incident_flow_id: &str, crew_id: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(incident_flow_id.as_bytes());
    hash.update([0]);
    hash.update(crew_id.as_bytes());
    format!("ambulance-v1-{:x}", hash.finalize())
}

// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Stores the incident and starts all three geocoding requests."
#[derive(Clone)]
struct PlanLookups {
    lookup_address: LookupAddress,
    select_location: SelectLocation,
}

impl Step for PlanLookups {
    type Input = Incident;

    fn execute(&self, context: &mut Context, input: Incident) -> HandlerResult<StepDecision> {
        if input.incident_number.trim().is_empty() || input.address.trim().is_empty() {
            return Ok(StepDecision::force_fail(
                "incident number and address are required",
            ));
        }
        INCIDENT.set(context, input)?;
        let lookups = PROVIDERS
            .into_iter()
            .map(|provider| StepMovement::to(&self.lookup_address, provider.to_owned()));
        Ok(StepDecision::go_to_many(
            lookups.chain([StepMovement::to(&self.select_location, ())]),
        ))
    }
}

// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Requests one provider's location and retries transient failures independently."
#[derive(Clone)]
struct LookupAddress(Services);

impl Step for LookupAddress {
    type Input = String;

    fn options(&self) -> StepOptions<String> {
        bounded_io(LOOKUP_TIMEOUT, 3).on_execute_failure_proceed_to(&LookupExhausted)
    }

    fn execute(&self, context: &mut Context, provider: String) -> HandlerResult<StepDecision> {
        let found = self.0.locate(context, &provider, &incident(context)?)?;
        LOCATIONS.publish(context, found)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Reports that one geocoding provider exhausted its retries."
struct LookupExhausted;

impl Step for LookupExhausted {
    type Input = String;

    fn execute(&self, context: &mut Context, provider: String) -> HandlerResult<StepDecision> {
        LOOKUP_FAILURES.publish(context, provider)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Commits the first usable location and immediately cancels the other lookups."
#[derive(Clone)]
struct SelectLocation {
    lookup_address: LookupAddress,
    find_stations: FindStations,
}

impl Step for SelectLocation {
    type Input = ();

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            LOCATIONS.for_one(),
            LOOKUP_FAILURES.for_n(PROVIDERS.len()),
        ]))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let Some(found) = LOCATIONS.condition_results(context)?.into_iter().next() else {
            return Ok(StepDecision::force_fail(
                "all geocoding providers exhausted their retries",
            ));
        };
        LOCATION.set(context, found)?;
        Ok(StepDecision::go_to(&self.find_stations, ()).cancel_sibling_step(&self.lookup_address))
    }
}

// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Gets the five nearest stations and requests one crew from each in parallel."
#[derive(Clone)]
struct FindStations {
    services: Services,
    request_crew: RequestCrew,
    select_crews: SelectCrews,
}

impl Step for FindStations {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        bounded_io(QUICK_TIMEOUT, 3)
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let stations = self.services.stations(context, &location(context)?)?;
        let unique: BTreeSet<_> = stations.iter().collect();
        if stations.len() != STATION_COUNT
            || unique.len() != STATION_COUNT
            || stations.iter().any(|station| station.trim().is_empty())
        {
            return Ok(StepDecision::force_fail(
                "directory did not supply five distinct stations",
            ));
        }
        let requests = stations
            .into_iter()
            .map(|station| StepMovement::to(&self.request_crew, station));
        Ok(StepDecision::go_to_many(
            requests.chain([StepMovement::to(&self.select_crews, ())]),
        ))
    }
}

// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Requests a crew and an arrival estimate from one station."
#[derive(Clone)]
struct RequestCrew(Services);

impl Step for RequestCrew {
    type Input = String;

    fn options(&self) -> StepOptions<String> {
        bounded_io(CREW_TIMEOUT, 3).on_execute_failure_proceed_to(&RosterExhausted)
    }

    fn execute(&self, context: &mut Context, station: String) -> HandlerResult<StepDecision> {
        let crew = self.0.request_crew(
            context,
            &incident(context)?.incident_number,
            &location(context)?,
            &station,
        )?;
        OFFERS.publish(context, crew)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Reports that a station could not be reached within its retry budget."
struct RosterExhausted;

impl Step for RosterExhausted {
    type Input = String;

    fn execute(&self, context: &mut Context, station: String) -> HandlerResult<StepDecision> {
        ROSTER_FAILURES.publish(context, station)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Selects the first two crew offers, withdraws outstanding requests, and starts both dispatches."
#[derive(Clone)]
struct SelectCrews {
    request_crew: RequestCrew,
    dispatch_crew: DispatchCrew,
}

impl Step for SelectCrews {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_durability(StepDurability::Sync)
    }

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            OFFERS.for_n(CREW_COUNT),
            ROSTER_FAILURES.for_n(STATION_COUNT - CREW_COUNT + 1),
        ]))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let offers = OFFERS.condition_results(context)?;
        let [first, second]: [Crew; CREW_COUNT] = match offers.try_into() {
            Ok(pair) => pair,
            Err(_) => {
                return Ok(StepDecision::force_fail(
                    "fewer than two stations could supply crews",
                ));
            }
        };
        if first.crew_id == second.crew_id {
            return Ok(StepDecision::force_fail(
                "two stations offered the same crew ID",
            ));
        }
        let plans: Vec<_> = CREW_SLOTS
            .into_iter()
            .zip([first, second])
            .map(|(slot, crew)| DispatchPlan {
                slot: slot.to_owned(),
                reference: dispatch_reference(context.flow_id(), &crew.crew_id),
                crew,
            })
            .collect();
        SELECTION.set(context, plans.clone())?;
        let dispatches = plans
            .into_iter()
            .map(|plan| StepMovement::to(&self.dispatch_crew, plan));
        Ok(
            StepDecision::go_to_many(dispatches.chain([StepMovement::to(&FinishIncident, ())]))
                .cancel_sibling_step(&self.request_crew),
        )
    }
}

// dex:group group-id:dispatch group-label:"Dispatch and confirm"
// dex:explanation text:"Dispatches one crew with its stable reference and stores the acknowledgment."
#[derive(Clone)]
struct DispatchCrew(Services);

impl Step for DispatchCrew {
    type Input = DispatchPlan;

    fn options(&self) -> StepOptions<DispatchPlan> {
        StepOptions::new()
            .execute_method_timeout(QUICK_TIMEOUT + Duration::from_secs(10))
            .execute_durability(StepDurability::Sync)
            .execute_retry(
                RetryPolicy::new()
                    .maximum_interval(Duration::from_secs(15))
                    .total_duration(Duration::from_secs(15 * 60)),
            )
            .on_execute_failure_proceed_to(&DispatchUnconfirmed)
    }

    fn execute(&self, context: &mut Context, plan: DispatchPlan) -> HandlerResult<StepDecision> {
        let receipt = self.0.dispatch(
            context,
            &incident(context)?.incident_number,
            &location(context)?,
            &plan.crew,
            &plan.reference,
        )?;
        DISPATCHES.set(context, &plan.slot, DispatchOutcome::Confirmed { receipt })?;
        DISPATCH_RESULTS.publish(context, true)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch and confirm"
// dex:explanation text:"Records that an attempted dispatch could not be confirmed."
struct DispatchUnconfirmed;

impl Step for DispatchUnconfirmed {
    type Input = DispatchPlan;

    fn execute(&self, context: &mut Context, plan: DispatchPlan) -> HandlerResult<StepDecision> {
        DISPATCHES.set(context, &plan.slot, DispatchOutcome::Unconfirmed)?;
        DISPATCH_RESULTS.publish(context, false)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch and confirm"
// dex:explanation text:"Closes the incident when both dispatch attempts have a recorded outcome."
struct FinishIncident;

impl Step for FinishIncident {
    type Input = ();

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(DISPATCH_RESULTS.for_n(CREW_COUNT)))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let confirmations = DISPATCH_RESULTS.condition_results(context)?;
        if confirmations.as_slice() == [true, true] {
            return Ok(StepDecision::graceful_complete(()));
        }
        Ok(StepDecision::force_fail(
            "one or more crew dispatches could not be confirmed",
        ))
    }
}
