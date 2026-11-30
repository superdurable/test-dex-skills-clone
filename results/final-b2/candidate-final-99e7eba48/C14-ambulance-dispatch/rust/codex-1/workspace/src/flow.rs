use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerResult, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Incident {
    pub number: String,
    pub address: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub provider: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Crew {
    pub station: usize,
    pub crew: String,
    pub eta_minutes: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct State {
    pub incident: Incident,
    pub status: String,
    pub location: Option<Location>,
    pub dispatched: Vec<Crew>,
}
pub static STATE: LazyLock<Attribute<State>> = LazyLock::new(|| Attribute::new("dispatch-state"));
static LOCATIONS: LazyLock<Channel<Option<Location>>> = LazyLock::new(|| Channel::new("locations"));
static CREWS: LazyLock<Channel<Crew>> = LazyLock::new(|| Channel::new("crews"));

// These functions stand in for services; each call completes immediately and has no open remote request.
fn geocode(provider: usize, _address: &str) -> Option<Location> {
    Some(Location {
        latitude: 47.6062,
        longitude: -122.3321,
        provider,
    })
}
fn nearest_stations(_location: &Location) -> Vec<usize> {
    vec![1, 2, 3, 4, 5]
}
fn request_crew(station: usize) -> Crew {
    Crew {
        station,
        crew: format!("crew-{station}"),
        eta_minutes: 5 + station as u32,
    }
}
fn end_lookup(_incident: &str, _provider: usize) {}
fn withdraw_station(_incident: &str, _station: usize) {}
fn dispatch(_reference: &str, _crew: &Crew) {} // fixed service accepts the reference and succeeds

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Lookup {
    incident: Incident,
    provider: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct StationRequest {
    station: usize,
}
#[derive(Default)]
pub struct DispatchFlow {
    begin: LocateAddress,
    lookup: LookUpAddress,
    failed: AbandonProvider,
    choose: ChooseLocation,
    ask: AskStations,
    request: RequestCrew,
    select: SelectCrews,
    send: DispatchCrews,
}
impl Flow for DispatchFlow {
    type StartInput = Incident;
    fn steps(&self) -> StepList<'_, Incident> {
        StepList::start(&self.begin)
            .and(&self.lookup)
            .and(&self.failed)
            .and(&self.choose)
            .and(&self.ask)
            .and(&self.request)
            .and(&self.select)
            .and(&self.send)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .channel(&LOCATIONS)
            .channel(&CREWS)
    }
}
// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Start the three address lookups."
#[derive(Default)]
struct LocateAddress;
impl Step for LocateAddress {
    type Input = Incident;
    fn execute(&self, c: &mut Context, incident: Incident) -> HandlerResult<StepDecision> {
        STATE.set(
            c,
            State {
                incident: incident.clone(),
                status: "locating".into(),
                location: None,
                dispatched: vec![],
            },
        )?;
        let mut m: Vec<_> = (1..=3)
            .map(|provider| {
                StepMovement::to(
                    &LookUpAddress,
                    Lookup {
                        incident: incident.clone(),
                        provider,
                    },
                )
            })
            .collect();
        m.push(StepMovement::to(&ChooseLocation, 0usize));
        Ok(StepDecision::go_to_many(m))
    }
}
// dex:group group-id:lookup group-label:"Lookup"
// dex:explanation text:"Ask one geocoding provider for a location."
#[derive(Default)]
struct LookUpAddress;
impl Step for LookUpAddress {
    type Input = Lookup;
    fn options(&self) -> StepOptions<Lookup> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(300))
            .heartbeat_timeout(Duration::from_secs(300))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(Duration::from_secs(930)),
            )
            .on_execute_failure_proceed_to(&AbandonProvider)
    }
    fn execute(&self, c: &mut Context, i: Lookup) -> HandlerResult<StepDecision> {
        LOCATIONS.publish(c, geocode(i.provider, &i.incident.address))?;
        Ok(StepDecision::dead_end())
    }
}
// dex:group group-id:lookup group-label:"Lookup"
// dex:explanation text:"Record a provider whose retries were exhausted."
#[derive(Default)]
struct AbandonProvider;
impl Step for AbandonProvider {
    type Input = Lookup;
    fn execute(&self, c: &mut Context, _: Lookup) -> HandlerResult<StepDecision> {
        LOCATIONS.publish(c, None)?;
        Ok(StepDecision::dead_end())
    }
}
// dex:group group-id:choose group-label:"Choose location"
// dex:explanation text:"Choose the first successful location and stop the remaining lookups."
#[derive(Default)]
struct ChooseLocation;
impl Step for ChooseLocation {
    type Input = usize;
    fn wait_for(&self, _: &mut Context, _: usize) -> HandlerResult<Wait> {
        Ok(Wait::until(LOCATIONS.for_one()))
    }
    fn execute(&self, c: &mut Context, failures: usize) -> HandlerResult<StepDecision> {
        let result = LOCATIONS
            .condition_results(c)?
            .into_iter()
            .next()
            .expect("one result");
        match result {
            Some(location) => {
                let mut state = STATE.get_required(c)?;
                state.location = Some(location);
                state.status = "location selected".into();
                STATE.set(c, state)?;
                Ok(StepDecision::go_to(&AskStations, ())
                    .cancel_step(&LookUpAddress)
                    .cancel_step(&AbandonProvider))
            }
            None if failures + 1 == 3 => {
                Ok(StepDecision::force_fail("all geocoding providers failed"))
            }
            None => Ok(StepDecision::go_to(&ChooseLocation, failures + 1)),
        }
    }
}
// dex:group group-id:stations group-label:"Stations"
// dex:explanation text:"End losing lookups and ask the five nearest stations."
#[derive(Default)]
struct AskStations;
impl Step for AskStations {
    type Input = ();
    fn execute(&self, c: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut s = STATE.get_required(c)?;
        let location = s.location.as_ref().expect("location chosen");
        for provider in 1..=3 {
            if provider != location.provider {
                end_lookup(&s.incident.number, provider);
            }
        }
        let stations = nearest_stations(location);
        s.status = "requesting crews".into();
        STATE.set(c, s)?;
        let mut m: Vec<_> = stations
            .into_iter()
            .map(|station| StepMovement::to(&RequestCrew, StationRequest { station }))
            .collect();
        m.push(StepMovement::to(&SelectCrews, Vec::<Crew>::new()));
        Ok(StepDecision::go_to_many(m))
    }
}
// dex:group group-id:request group-label:"Request crews"
// dex:explanation text:"Request a crew from one station."
#[derive(Default)]
struct RequestCrew;
impl Step for RequestCrew {
    type Input = StationRequest;
    fn options(&self) -> StepOptions<StationRequest> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(300))
            .heartbeat_timeout(Duration::from_secs(300))
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(3)
                    .total_duration(Duration::from_secs(930)),
            )
    }
    fn execute(&self, c: &mut Context, i: StationRequest) -> HandlerResult<StepDecision> {
        CREWS.publish(c, request_crew(i.station))?;
        Ok(StepDecision::dead_end())
    }
}
// dex:group group-id:select group-label:"Select crews"
// dex:explanation text:"Select the first two station responses and stop the other requests."
#[derive(Default)]
struct SelectCrews;
impl Step for SelectCrews {
    type Input = Vec<Crew>;
    fn wait_for(&self, _: &mut Context, _: Vec<Crew>) -> HandlerResult<Wait> {
        Ok(Wait::until(CREWS.for_one()))
    }
    fn execute(&self, c: &mut Context, mut crews: Vec<Crew>) -> HandlerResult<StepDecision> {
        crews.extend(CREWS.condition_results(c)?);
        if crews.len() < 2 {
            return Ok(StepDecision::go_to(&SelectCrews, crews));
        }
        Ok(StepDecision::go_to(&DispatchCrews, crews).cancel_step(&RequestCrew))
    }
}
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Withdraw remaining requests and dispatch the selected crews."
#[derive(Default)]
struct DispatchCrews;
impl Step for DispatchCrews {
    type Input = Vec<Crew>;
    fn execute(&self, c: &mut Context, crews: Vec<Crew>) -> HandlerResult<StepDecision> {
        let mut s = STATE.get_required(c)?;
        for station in nearest_stations(s.location.as_ref().expect("location")) {
            if !crews.iter().any(|crew| crew.station == station) {
                withdraw_station(&s.incident.number, station);
            }
        }
        for crew in &crews {
            let reference = format!("{}:station:{}", s.incident.number, crew.station);
            dispatch(&reference, crew);
        }
        s.dispatched = crews;
        s.status = "dispatched".into();
        STATE.set(c, s.clone())?;
        Ok(StepDecision::graceful_complete(s))
    }
}
