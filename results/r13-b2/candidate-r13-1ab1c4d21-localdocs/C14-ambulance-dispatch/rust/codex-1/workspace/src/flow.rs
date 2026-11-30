use std::{collections::HashSet, sync::LazyLock, time::Duration};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::{
    digest,
    services::{CREW_TIMEOUT, Crew, LOOKUP_TIMEOUT, Location, Receipt, SHORT_TIMEOUT, Services},
};

const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];
const STATION_COUNT: usize = 5;
const CREW_COUNT: usize = 2;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Incident {
    pub incident_number: String,
    pub address: String,
}

pub static INCIDENT: LazyLock<Attribute<Incident>> = LazyLock::new(|| Attribute::new("incident"));
pub static PHASE: LazyLock<Attribute<Phase>> = LazyLock::new(|| Attribute::new("phase"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static SELECTED_CREWS: LazyLock<Attribute<[Crew; CREW_COUNT]>> =
    LazyLock::new(|| Attribute::new("selected-crews"));
pub static RECEIPTS: LazyLock<AttributeMap<Receipt>> =
    LazyLock::new(|| AttributeMap::new("dispatch-receipts"));
pub static FAILURE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("failure"));

static LOCATIONS: LazyLock<Channel<Location>> = LazyLock::new(|| Channel::new("location-replies"));
static LOOKUP_FAILURES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("exhausted-lookups"));
static OFFERED_CREWS: LazyLock<Channel<Crew>> = LazyLock::new(|| Channel::new("crew-replies"));
static CREW_FAILURES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("exhausted-stations"));
static DISPATCH_RESULTS: LazyLock<Channel<Result<Receipt, String>>> =
    LazyLock::new(|| Channel::new("dispatch-results"));

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Locating,
    FindingStations,
    RequestingCrews,
    Dispatching,
    Dispatched,
    Failed,
}

#[derive(Clone)]
pub struct AmbulanceIncident {
    open: OpenIncident,
    lookup: LocateAddress,
    select_location: SelectLocation,
    find_stations: FindStations,
    request_crew: RequestCrew,
    select_crews: SelectCrews,
    dispatch: DispatchCrew,
}

impl AmbulanceIncident {
    pub fn new(services: Services) -> Self {
        let lookup = LocateAddress {
            services: services.clone(),
        };
        let request_crew = RequestCrew {
            services: services.clone(),
        };
        let dispatch = DispatchCrew {
            services: services.clone(),
        };
        let select_crews = SelectCrews {
            dispatch: dispatch.clone(),
            request_crew: request_crew.clone(),
        };
        let find_stations = FindStations {
            services,
            request_crew: request_crew.clone(),
            select_crews: select_crews.clone(),
        };
        let select_location = SelectLocation {
            find_stations: find_stations.clone(),
            lookup: lookup.clone(),
        };
        Self {
            open: OpenIncident {
                lookup: lookup.clone(),
                select_location: select_location.clone(),
            },
            lookup,
            select_location,
            find_stations,
            request_crew,
            select_crews,
            dispatch,
        }
    }
}

impl Flow for AmbulanceIncident {
    type StartInput = Incident;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open)
            .and(&self.lookup)
            .and(&LookupExhausted)
            .and(&self.select_location)
            .and(&self.find_stations)
            .and(&DirectoryExhausted)
            .and(&self.request_crew)
            .and(&StationExhausted)
            .and(&self.select_crews)
            .and(&self.dispatch)
            .and(&DispatchUnconfirmed)
            .and(&FinishIncident)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT)
            .attribute(&PHASE)
            .attribute(&LOCATION)
            .attribute(&SELECTED_CREWS)
            .attribute_map(&RECEIPTS)
            .attribute(&FAILURE)
            .channel(&LOCATIONS)
            .channel(&LOOKUP_FAILURES)
            .channel(&OFFERED_CREWS)
            .channel(&CREW_FAILURES)
            .channel(&DISPATCH_RESULTS)
    }
}

// dex:group group-id:location group-label:"Locate the incident"
// dex:explanation text:"Starts lookups with all three geocoding providers."
#[derive(Clone)]
struct OpenIncident {
    lookup: LocateAddress,
    select_location: SelectLocation,
}

impl Step for OpenIncident {
    type Input = Incident;

    fn execute(&self, _: &mut Context, incident: Incident) -> HandlerResult<StepDecision> {
        let mut next: Vec<_> = PROVIDERS
            .into_iter()
            .map(|provider| {
                StepMovement::to(
                    &self.lookup,
                    Lookup {
                        provider: provider.to_owned(),
                        incident: incident.clone(),
                    },
                )
            })
            .collect();
        next.push(StepMovement::to(
            &self.select_location,
            incident.incident_number,
        ));
        Ok(StepDecision::go_to_many(next))
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Lookup {
    provider: String,
    incident: Incident,
}

// dex:group group-id:location group-label:"Locate the incident"
// dex:explanation text:"Gets a location from one provider within a bounded retry budget."
#[derive(Clone)]
struct LocateAddress {
    services: Services,
}

impl Step for LocateAddress {
    type Input = Lookup;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(LOOKUP_TIMEOUT + Duration::from_secs(10))
            .heartbeat_timeout(LOOKUP_TIMEOUT + Duration::from_secs(10))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(Duration::from_secs(600)),
            )
            .on_execute_failure_proceed_to(&LookupExhausted)
    }

    fn execute(&self, context: &mut Context, input: Lookup) -> HandlerResult<StepDecision> {
        let Some(location) = self.services.locate(
            context,
            &input.provider,
            &input.incident.incident_number,
            &input.incident.address,
        )?
        else {
            return Ok(StepDecision::dead_end());
        };
        if location.provider != input.provider
            || !(-90.0..=90.0).contains(&location.latitude)
            || !(-180.0..=180.0).contains(&location.longitude)
        {
            return Err(HandlerError::new(
                "InvalidLocation",
                "Invalid geocoder reply",
            ));
        }
        LOCATIONS.publish(context, location)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:location group-label:"Locate the incident"
// dex:explanation text:"Reports that this provider exhausted its lookup attempts."
struct LookupExhausted;

impl Step for LookupExhausted {
    type Input = Lookup;

    fn execute(&self, context: &mut Context, input: Lookup) -> HandlerResult<StepDecision> {
        LOOKUP_FAILURES.publish(context, input.provider)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:location group-label:"Locate the incident"
// dex:explanation text:"Commits the first successful location and cancels the remaining lookups."
#[derive(Clone)]
struct SelectLocation {
    find_stations: FindStations,
    lookup: LocateAddress,
}

impl Step for SelectLocation {
    type Input = String;

    fn wait_for(&self, _: &mut Context, _: String) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            LOCATIONS.for_one(),
            LOOKUP_FAILURES.for_n(PROVIDERS.len()),
        ]))
    }

    fn execute(
        &self,
        context: &mut Context,
        incident_number: String,
    ) -> HandlerResult<StepDecision> {
        let Some(location) = LOCATIONS.condition_results(context)?.into_iter().next() else {
            let message = "All three geocoding providers exhausted their attempts.";
            record_failure(context, message)?;
            return Ok(StepDecision::force_fail(message));
        };

        LOCATION.set(context, location.clone())?;
        PHASE.set(context, Phase::FindingStations)?;
        Ok(StepDecision::go_to(
            &self.find_stations,
            LocatedIncident {
                incident_number,
                location,
            },
        )
        .cancel_sibling_step(&self.lookup))
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct LocatedIncident {
    incident_number: String,
    location: Location,
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Finds the five closest stations and starts a crew request at each one."
#[derive(Clone)]
struct FindStations {
    services: Services,
    request_crew: RequestCrew,
    select_crews: SelectCrews,
}

impl Step for FindStations {
    type Input = LocatedIncident;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(SHORT_TIMEOUT + Duration::from_secs(5))
            .execute_retry(RetryPolicy::new().maximum_attempts(3))
            .on_execute_failure_proceed_to(&DirectoryExhausted)
    }

    fn execute(
        &self,
        context: &mut Context,
        incident: LocatedIncident,
    ) -> HandlerResult<StepDecision> {
        let Some(stations) = self.services.nearest(context, &incident.location)? else {
            return Ok(StepDecision::dead_end());
        };
        if stations.len() != STATION_COUNT
            || stations.iter().any(String::is_empty)
            || stations.iter().collect::<HashSet<_>>().len() != STATION_COUNT
        {
            return Err(HandlerError::new(
                "InvalidStationDirectory",
                "Expected five distinct station IDs",
            ));
        }

        PHASE.set(context, Phase::RequestingCrews)?;
        let mut next: Vec<_> = stations
            .into_iter()
            .map(|station_id| {
                StepMovement::to(
                    &self.request_crew,
                    StationRequest {
                        station_id,
                        incident: incident.clone(),
                    },
                )
            })
            .collect();
        next.push(StepMovement::to(&self.select_crews, incident));
        Ok(StepDecision::go_to_many(next))
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Fails the incident when the station directory cannot provide five stations."
struct DirectoryExhausted;

impl Step for DirectoryExhausted {
    type Input = LocatedIncident;

    fn execute(&self, context: &mut Context, _: LocatedIncident) -> HandlerResult<StepDecision> {
        let message = "Could not obtain five stations from the station directory.";
        record_failure(context, message)?;
        Ok(StepDecision::force_fail(message))
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct StationRequest {
    station_id: String,
    incident: LocatedIncident,
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Opens one station request and withdraws it when Dex cancels this Step."
#[derive(Clone)]
struct RequestCrew {
    services: Services,
}

impl Step for RequestCrew {
    type Input = StationRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(CREW_TIMEOUT + Duration::from_secs(10))
            .heartbeat_timeout(CREW_TIMEOUT + Duration::from_secs(10))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(2)
                    .total_duration(Duration::from_secs(660)),
            )
            .on_execute_failure_proceed_to(&StationExhausted)
    }

    fn execute(&self, context: &mut Context, input: StationRequest) -> HandlerResult<StepDecision> {
        let Some(crew) = self.services.request_crew(
            context,
            &input.station_id,
            &input.incident.incident_number,
            &input.incident.location,
        )?
        else {
            return Ok(StepDecision::dead_end());
        };
        if crew.station_id != input.station_id || crew.crew_id.is_empty() {
            return Err(HandlerError::new(
                "InvalidCrewReply",
                "Invalid roster reply",
            ));
        }
        OFFERED_CREWS.publish(context, crew)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Reports a station whose crew request attempts were exhausted."
struct StationExhausted;

impl Step for StationExhausted {
    type Input = StationRequest;

    fn execute(&self, context: &mut Context, input: StationRequest) -> HandlerResult<StepDecision> {
        CREW_FAILURES.publish(context, input.station_id)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Selects the first two responding stations and withdraws other requests."
#[derive(Clone)]
struct SelectCrews {
    dispatch: DispatchCrew,
    request_crew: RequestCrew,
}

impl Step for SelectCrews {
    type Input = LocatedIncident;

    fn wait_for(&self, _: &mut Context, _: LocatedIncident) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            OFFERED_CREWS.for_n(CREW_COUNT),
            CREW_FAILURES.for_n(STATION_COUNT - CREW_COUNT + 1),
        ]))
    }

    fn execute(
        &self,
        context: &mut Context,
        incident: LocatedIncident,
    ) -> HandlerResult<StepDecision> {
        let Ok([first, second]) =
            <[Crew; CREW_COUNT]>::try_from(OFFERED_CREWS.condition_results(context)?)
        else {
            let message = "Fewer than two stations could provide a crew.";
            record_failure(context, message)?;
            return Ok(StepDecision::force_fail(message));
        };

        SELECTED_CREWS.set(context, [first.clone(), second.clone()])?;
        PHASE.set(context, Phase::Dispatching)?;
        Ok(StepDecision::go_to_many([
            StepMovement::to(
                &self.dispatch,
                DispatchOrder {
                    incident: incident.clone(),
                    crew: first,
                    slot: 0,
                },
            ),
            StepMovement::to(
                &self.dispatch,
                DispatchOrder {
                    incident,
                    crew: second,
                    slot: 1,
                },
            ),
            StepMovement::to(&FinishIncident, ()),
        ])
        .cancel_sibling_step(&self.request_crew))
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct DispatchOrder {
    incident: LocatedIncident,
    crew: Crew,
    slot: usize,
}

pub fn receipt_slot(slot: usize) -> &'static str {
    ["first", "second"][slot]
}

fn dispatch_reference(order: &DispatchOrder) -> String {
    format!(
        "ambulance-{}",
        digest(&[&order.incident.incident_number, &order.crew.crew_id])
    )
}

// dex:group group-id:dispatch group-label:"Dispatch the crews"
// dex:explanation text:"Dispatches one crew with a stable reference and records its receipt."
#[derive(Clone)]
struct DispatchCrew {
    services: Services,
}

impl Step for DispatchCrew {
    type Input = DispatchOrder;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(SHORT_TIMEOUT + Duration::from_secs(5))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(8)
                    .maximum_interval(Duration::from_secs(10))
                    .total_duration(Duration::from_secs(180)),
            )
            .on_execute_failure_proceed_to(&DispatchUnconfirmed)
    }

    fn execute(&self, context: &mut Context, order: DispatchOrder) -> HandlerResult<StepDecision> {
        let reference = dispatch_reference(&order);
        let Some(receipt) = self.services.dispatch(
            context,
            &order.incident.incident_number,
            &order.incident.location,
            &order.crew,
            &reference,
        )?
        else {
            return Ok(StepDecision::dead_end());
        };
        if receipt.crew_id != order.crew.crew_id
            || receipt.reference != reference
            || receipt.dispatch_number.is_empty()
        {
            return Err(HandlerError::new(
                "InvalidDispatchReceipt",
                "Invalid dispatch service receipt",
            ));
        }
        RECEIPTS.set(context, receipt_slot(order.slot), receipt.clone())?;
        DISPATCH_RESULTS.publish(context, Ok(receipt))?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch the crews"
// dex:explanation text:"Records the crew and reference when dispatch cannot be confirmed."
struct DispatchUnconfirmed;

impl Step for DispatchUnconfirmed {
    type Input = DispatchOrder;

    fn execute(&self, context: &mut Context, order: DispatchOrder) -> HandlerResult<StepDecision> {
        DISPATCH_RESULTS.publish(
            context,
            Err(format!(
                "{} ({})",
                order.crew.crew_id,
                dispatch_reference(&order)
            )),
        )?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch the crews"
// dex:explanation text:"Waits for both dispatch outcomes and records the incident's final result."
struct FinishIncident;

impl Step for FinishIncident {
    type Input = ();

    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::until(DISPATCH_RESULTS.for_n(CREW_COUNT)))
    }

    fn execute(&self, context: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut confirmed = Vec::new();
        let mut unconfirmed = Vec::new();
        for result in DISPATCH_RESULTS.condition_results(context)? {
            match result {
                Ok(receipt) => confirmed.push(receipt),
                Err(crew) => unconfirmed.push(crew),
            }
        }
        if !unconfirmed.is_empty() {
            let message = format!(
                "Dispatch could not be confirmed for {}.",
                unconfirmed.join(", ")
            );
            record_failure(context, &message)?;
            return Ok(StepDecision::force_fail(message));
        }

        PHASE.set(context, Phase::Dispatched)?;
        Ok(StepDecision::force_complete(confirmed))
    }
}

fn record_failure(context: &mut Context, message: &str) -> HandlerResult<()> {
    FAILURE.set(context, message.to_owned())?;
    PHASE.set(context, Phase::Failed)
}
