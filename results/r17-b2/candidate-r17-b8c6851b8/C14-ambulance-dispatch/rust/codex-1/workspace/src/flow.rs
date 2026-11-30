use std::{sync::LazyLock, time::Duration};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Registry, RetryPolicy, SdkResult, Step, StepDecision, StepDurability,
    StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::services::Services;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Incident {
    pub incident_number: String,
    pub address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Location {
    pub provider: String,
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Crew {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchReceipt {
    pub dispatch_number: String,
    pub crew_id: String,
    pub reference: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchRequest {
    slot: String,
    pub reference: String,
    pub incident_number: String,
    pub crew: Crew,
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DispatchOutcome {
    Confirmed { receipt: DispatchReceipt },
    Unconfirmed { reference: String },
}

pub static INCIDENT: LazyLock<Attribute<Incident>> = LazyLock::new(|| Attribute::new("incident"));
pub static LOCATION: LazyLock<Attribute<Location>> = LazyLock::new(|| Attribute::new("location"));
pub static STATIONS: LazyLock<Attribute<Vec<String>>> =
    LazyLock::new(|| Attribute::new("nearest-stations"));
pub static SELECTED_CREWS: LazyLock<Attribute<[Crew; 2]>> =
    LazyLock::new(|| Attribute::new("selected-crews"));
pub static DISPATCHES: LazyLock<AttributeMap<DispatchOutcome>> =
    LazyLock::new(|| AttributeMap::new("dispatches"));
static DISPATCH_FINISHED: LazyLock<Channel<bool>> =
    LazyLock::new(|| Channel::new("dispatch-finished"));

pub const CREW_SLOTS: [&str; 2] = ["first", "second"];

pub fn identity_hash(parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    format!("{:x}", digest.finalize())
}

pub struct AmbulanceDispatch {
    locate: LocateAddress,
    directory: FindNearestStations,
    roster: RequestCrews,
    dispatch: DispatchCrew,
    unconfirmed: RecordUnconfirmedDispatch,
    finish: FinishDispatch,
}

impl AmbulanceDispatch {
    pub fn new(services: Services) -> Self {
        Self {
            locate: LocateAddress {
                services: services.clone(),
            },
            directory: FindNearestStations {
                services: services.clone(),
            },
            roster: RequestCrews {
                services: services.clone(),
            },
            dispatch: DispatchCrew { services },
            unconfirmed: RecordUnconfirmedDispatch,
            finish: FinishDispatch,
        }
    }

    pub fn registry(&self) -> SdkResult<Registry> {
        Registry::new().register(Self::new(self.locate.services.clone()))
    }
}

impl Flow for AmbulanceDispatch {
    type StartInput = Incident;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.locate)
            .and(&self.directory)
            .and(&self.roster)
            .and(&self.dispatch)
            .and(&self.unconfirmed)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&INCIDENT)
            .attribute(&LOCATION)
            .attribute(&STATIONS)
            .attribute(&SELECTED_CREWS)
            .attribute_map(&DISPATCHES)
            .channel(&DISPATCH_FINISHED)
    }
}

// dex:group group-id:location group-label:"Locate incident"
// dex:explanation text:"Takes the first successful geocoding response and closes the other requests."
struct LocateAddress {
    services: Services,
}

impl Step for LocateAddress {
    type Input = Incident;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(560))
            .heartbeat_timeout(Duration::from_secs(560))
            .execute_durability(StepDurability::Sync)
    }

    fn execute(&self, context: &mut Context, incident: Incident) -> HandlerResult<StepDecision> {
        let location = match self.services.run(context, self.services.locate(&incident)) {
            Some(Ok(location)) => location,
            Some(Err(error)) => return Ok(StepDecision::force_fail(error.to_string())),
            None => return Ok(StepDecision::dead_end()),
        };
        INCIDENT.set(context, incident)?;
        LOCATION.set(context, location)?;
        Ok(StepDecision::go_to(
            &FindNearestStations {
                services: self.services.clone(),
            },
            (),
        ))
    }
}

// dex:group group-id:roster group-label:"Select crews"
// dex:explanation text:"Finds the five stations nearest to the committed incident location."
struct FindNearestStations {
    services: Services,
}

impl Step for FindNearestStations {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(20))
            .execute_retry(RetryPolicy::new().maximum_attempts(3))
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let location = LOCATION.get_required(context)?;
        let Some(stations) = self
            .services
            .run(context, self.services.nearest_stations(&location))
        else {
            return Ok(StepDecision::dead_end());
        };
        STATIONS.set(
            context,
            stations
                .map_err(|error| HandlerError::new("StationDirectory", format!("{error:#}")))?,
        )?;
        Ok(StepDecision::go_to(
            &RequestCrews {
                services: self.services.clone(),
            },
            (),
        ))
    }
}

// dex:group group-id:roster group-label:"Select crews"
// dex:explanation text:"Selects the first two crews and closes the remaining station requests."
struct RequestCrews {
    services: Services,
}

impl Step for RequestCrews {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(320))
            .heartbeat_timeout(Duration::from_secs(320))
            .execute_durability(StepDurability::Sync)
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let incident = INCIDENT.get_required(context)?;
        let location = LOCATION.get_required(context)?;
        let stations = STATIONS.get_required(context)?;
        let crews = match self.services.run(
            context,
            self.services.request_crews(&incident, &location, &stations),
        ) {
            Some(Ok(crews)) => crews,
            Some(Err(error)) => return Ok(StepDecision::force_fail(error.to_string())),
            None => return Ok(StepDecision::dead_end()),
        };

        let [first, second] = crews.clone();
        let first = dispatch_request(CREW_SLOTS[0], first, &incident, &location);
        let second = dispatch_request(CREW_SLOTS[1], second, &incident, &location);
        SELECTED_CREWS.set(context, crews)?;
        let dispatch = DispatchCrew {
            services: self.services.clone(),
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&dispatch, first),
            StepMovement::to(&dispatch, second),
            StepMovement::to(&FinishDispatch, ()),
        ]))
    }
}

fn dispatch_request(
    slot: &str,
    crew: Crew,
    incident: &Incident,
    location: &Location,
) -> DispatchRequest {
    DispatchRequest {
        slot: slot.to_owned(),
        reference: format!(
            "ambulance-{}",
            identity_hash(&[&incident.incident_number, &crew.crew_id])
        ),
        incident_number: incident.incident_number.clone(),
        crew,
        latitude: location.latitude,
        longitude: location.longitude,
    }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Dispatches one selected crew using the same reference on every retry."
struct DispatchCrew {
    services: Services,
}

impl Step for DispatchCrew {
    type Input = DispatchRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(20))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(1))
                    .maximum_interval(Duration::from_secs(10))
                    .maximum_attempts(8)
                    .total_duration(Duration::from_secs(180)),
            )
            .execute_durability(StepDurability::Sync)
            .on_execute_failure_proceed_to(&RecordUnconfirmedDispatch)
    }

    fn execute(
        &self,
        context: &mut Context,
        request: DispatchRequest,
    ) -> HandlerResult<StepDecision> {
        let Some(result) = self.services.run(context, self.services.dispatch(&request)) else {
            return Ok(StepDecision::dead_end());
        };
        let receipt =
            result.map_err(|error| HandlerError::new("DispatchRequest", format!("{error:#}")))?;
        DISPATCHES.set(
            context,
            &request.slot,
            DispatchOutcome::Confirmed { receipt },
        )?;
        DISPATCH_FINISHED.publish(context, true)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Records the reference when Dex exhausts retries without a dispatch confirmation."
struct RecordUnconfirmedDispatch;

impl Step for RecordUnconfirmedDispatch {
    type Input = DispatchRequest;

    fn execute(
        &self,
        context: &mut Context,
        request: DispatchRequest,
    ) -> HandlerResult<StepDecision> {
        DISPATCHES.set(
            context,
            &request.slot,
            DispatchOutcome::Unconfirmed {
                reference: request.reference,
            },
        )?;
        DISPATCH_FINISHED.publish(context, false)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Waits for both dispatch outcomes and completes only when both are confirmed."
struct FinishDispatch;

impl Step for FinishDispatch {
    type Input = ();

    fn wait_for(&self, _: &mut Context, (): ()) -> HandlerResult<Wait> {
        Ok(Wait::until(DISPATCH_FINISHED.for_n(2)))
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let outcomes = DISPATCH_FINISHED.condition_results(context)?;
        if outcomes.iter().all(|confirmed| *confirmed) {
            return Ok(StepDecision::graceful_complete(()));
        }
        Ok(StepDecision::force_fail(
            "at least one crew dispatch remains unconfirmed",
        ))
    }
}
