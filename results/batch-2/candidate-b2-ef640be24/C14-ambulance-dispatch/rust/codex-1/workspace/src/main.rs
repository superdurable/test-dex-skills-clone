use dex_sdk::{
    Attribute, BlobCache, BlobCacheConfig, Client, ClientOptions, Context, Flow, HandlerResult,
    IdReusePolicy, Join, JoinRound, PersistenceSchema, PullWorkerOptions, Registry, RetryPolicy,
    StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions, Wait, Worker,
    WorkerOptions,
};
use serde::{Deserialize, Serialize};
use std::{
    error::Error,
    sync::{Arc, LazyLock},
    thread,
    time::Duration,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
struct IncidentInput {
    number: String,
    address: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Location {
    provider: String,
    latitude: f64,
    longitude: f64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Crew {
    station: String,
    crew: String,
    eta_minutes: u32,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct IncidentState {
    location: Option<Location>,
    dispatched: Vec<Crew>,
}
static STATE: LazyLock<Attribute<IncidentState>> =
    LazyLock::new(|| Attribute::new("incident-state"));
static REPLIES: LazyLock<Join<Crew>> = LazyLock::new(|| Join::new("station-replies"));

#[derive(Default)]
struct Incident {
    start: Start,
    locate: Locate,
    lookup_failed: LookupFailed,
    stations: Stations,
    roster: Roster,
    choose: Choose,
    dispatch: Dispatch,
}
impl Flow for Incident {
    type StartInput = IncidentInput;
    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start)
            .and(&self.locate)
            .and(&self.lookup_failed)
            .and(&self.stations)
            .and(&self.roster)
            .and(&self.choose)
            .and(&self.dispatch)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE).join(&REPLIES)
    }
}
// dex:group group-id:location group-label:"Locate"
// dex:explanation text:"Start three independent address lookups."
#[derive(Default)]
struct Start;
impl Step for Start {
    type Input = IncidentInput;
    fn execute(&self, _: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to_many((0..3).map(|provider| {
            StepMovement::to(
                &Locate,
                Lookup {
                    input: input.clone(),
                    provider,
                },
            )
        })))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Lookup {
    input: IncidentInput,
    provider: usize,
}
// dex:group group-id:location group-label:"Locate"
// dex:explanation text:"Use the first successful location and cancel the other lookups."
#[derive(Default)]
struct Locate;
impl Step for Locate {
    type Input = Lookup;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(300))
            .execute_retry(RetryPolicy::new().maximum_attempts(3))
            .on_execute_failure_proceed_to(&LookupFailed)
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let location = geocode(input.provider, &input.input.address);
        STATE.set(
            context,
            IncidentState {
                location: Some(location.clone()),
                dispatched: vec![],
            },
        )?;
        Ok(StepDecision::go_to(&Stations, location).cancel_sibling_step(&Locate))
    }
}
// dex:group group-id:location group-label:"Locate"
// dex:explanation text:"Give up on one failed provider while other lookups continue."
#[derive(Default)]
struct LookupFailed;
impl Step for LookupFailed {
    type Input = Lookup;
    fn execute(&self, _: &mut Context, _: Lookup) -> HandlerResult<StepDecision> {
        Ok(StepDecision::dead_end())
    }
}
// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Ask the five nearest stations for crews."
#[derive(Default)]
struct Stations;
impl Step for Stations {
    type Input = Location;
    fn execute(&self, context: &mut Context, location: Location) -> HandlerResult<StepDecision> {
        let branches = nearest_stations(&location)
            .into_iter()
            .map(|station| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &Roster,
                        RosterInput {
                            station,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements =
            REPLIES.fork(context, branches, |round| StepMovement::to(&Choose, round))?;
        Ok(StepDecision::go_to_many(movements))
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct RosterInput {
    station: String,
    round: JoinRound,
}
// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Receive a station's crew and arrival estimate."
#[derive(Default)]
struct Roster;
impl Step for Roster {
    type Input = RosterInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_method_timeout(Duration::from_secs(300))
    }
    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        REPLIES.end_branch(context, &input.round, roster(&input.station))
    }
}
// dex:group group-id:crews group-label:"Find crews"
// dex:explanation text:"Select the first two answers and withdraw the remaining requests."
#[derive(Default)]
struct Choose;
impl Step for Choose {
    type Input = JoinRound;
    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(REPLIES.for_branches(&round, 2)))
    }
    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let crews = REPLIES.branch_results(context, &round)?;
        Ok(
            StepDecision::go_to(&Dispatch, crews.into_iter().take(2).collect::<Vec<_>>())
                .cancel_sibling_step(&Roster),
        )
    }
}
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both selected crews using stable references."
#[derive(Default)]
struct Dispatch;
impl Step for Dispatch {
    type Input = Vec<Crew>;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_method_timeout(Duration::from_secs(30))
    }
    fn execute(&self, context: &mut Context, crews: Vec<Crew>) -> HandlerResult<StepDecision> {
        for crew in &crews {
            dispatch_crew(&format!("{}/{}", context.flow_id(), crew.station), crew);
        }
        let mut state = STATE.get_required(context)?;
        state.dispatched = crews;
        STATE.set(context, state.clone())?;
        Ok(StepDecision::graceful_complete(state))
    }
}
fn geocode(provider: usize, _: &str) -> Location {
    Location {
        provider: format!("provider-{}", provider + 1),
        latitude: 47.6062,
        longitude: -122.3321,
    }
}
fn nearest_stations(_: &Location) -> Vec<String> {
    (1..=5).map(|n| format!("station-{n}")).collect()
}
fn roster(station: &str) -> Crew {
    Crew {
        station: station.into(),
        crew: format!("crew-{station}"),
        eta_minutes: 8,
    }
}
fn dispatch_crew(_: &str, _: &Crew) {}

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 {
        return Err("usage: ambulance-dispatch SERVER INCIDENT ADDRESS".into());
    }
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        std::env::temp_dir().join("ambulance-dex-cache"),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(Incident::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        cache.clone(),
        WorkerOptions::new()
            .server_address(&args[1])
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Client::try_new(
        registry,
        cache.clone(),
        ClientOptions::new().server_address(&args[1]),
    )?;
    let running = worker.clone();
    let handle = thread::spawn(move || running.start());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = (|| -> Result<(), Box<dyn Error>> {
        runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;
        let id = format!(
            "incident-{}",
            args[2]
                .as_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
        let run = client.start_flow_with_options(
            &Incident::default(),
            &id,
            IncidentInput {
                number: args[2].clone(),
                address: args[3].clone(),
            },
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::Disallow)
                .request_id(format!("start/{id}")),
        )?;
        println!("Started {id}, run {run}");
        let result = client.wait_for_flow_with_timeout(&id, Duration::from_secs(60))?;
        println!("{result:?}");
        let (state,) = client.get_attributes(&id, (&*STATE,))?;
        println!("State: {}", serde_json::to_string_pretty(&state)?);
        Ok(())
    })();
    worker.stop();
    handle.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    result
}
