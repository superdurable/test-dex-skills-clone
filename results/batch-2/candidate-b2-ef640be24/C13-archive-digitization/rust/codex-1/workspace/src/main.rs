use dex_sdk::{
    Attribute, BlobCache, BlobCacheConfig, Channel, Client, ClientOptions, Context, Flow,
    HandlerResult, IdReusePolicy, Join, JoinRound, PersistenceSchema, PullWorkerOptions, Registry,
    Rpc, RpcList, StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions, Timer,
    Wait, Worker, WorkerOptions,
};
use serde::{Deserialize, Serialize};
use std::{
    env,
    error::Error,
    path::PathBuf,
    sync::{Arc, LazyLock},
    thread,
    time::Duration,
};

static STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("stop-requested"));
static OCR: LazyLock<Attribute<Progress>> = LazyLock::new(|| Attribute::new("ocr-progress"));
static COLOR: LazyLock<Attribute<Progress>> = LazyLock::new(|| Attribute::new("color-progress"));
static OCR_STOP: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("ocr-stop"));
static COLOR_STOP: LazyLock<Channel<()>> = LazyLock::new(|| Channel::new("color-stop"));
static JOIN: LazyLock<Join<()>> = LazyLock::new(|| Join::new("tracks-finished"));
const STOP_DIGITIZATION: Rpc<(), ()> = Rpc::new("StopDigitization");

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Start {
    customer: String,
    boxes: u32,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Progress {
    done: u32,
    stopped_early: bool,
    finished: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Track {
    request: Start,
    round: JoinRound,
    kind: Kind,
    next: u32,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum Kind {
    Ocr,
    Color,
}
fn progress(kind: Kind) -> &'static Attribute<Progress> {
    match kind {
        Kind::Ocr => &OCR,
        Kind::Color => &COLOR,
    }
}

#[derive(Default)]
struct Digitization {
    start: StartTracks,
    reserve: ReserveBox,
    process: ProcessBox,
    pause: Pause,
    finish: Finish,
}
impl Flow for Digitization {
    type StartInput = Start;
    fn steps(&self) -> StepList<'_, Start> {
        StepList::start(&self.start)
            .and(&self.reserve)
            .and(&self.process)
            .and(&self.pause)
            .and(&self.finish)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STOP)
            .attribute(&OCR)
            .attribute(&COLOR)
            .channel(&OCR_STOP)
            .channel(&COLOR_STOP)
            .join(&JOIN)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(STOP_DIGITIZATION.lock(STOP.lock()), Self::stop)
    }
}
impl Digitization {
    fn stop(&self, ctx: &mut Context) -> HandlerResult<()> {
        STOP.set(ctx, true)?;
        OCR_STOP.publish(ctx, ())?;
        COLOR_STOP.publish(ctx, ())
    }
}

// dex:group group-id:digitization group-label:"Digitization"
// dex:explanation text:"Start the independent processing tracks and their join."
#[derive(Default)]
struct StartTracks;
impl Step for StartTracks {
    type Input = Start;
    fn execute(&self, ctx: &mut Context, input: Start) -> HandlerResult<StepDecision> {
        if input.boxes == 0 || input.boxes > 2000 || input.customer.trim().is_empty() {
            return Ok(StepDecision::force_fail(
                "customer is required and boxes must be 1..=2000",
            ));
        }
        OCR.set(ctx, Progress::default())?;
        COLOR.set(ctx, Progress::default())?;
        let a = input.clone();
        let b = input;
        let branches: Vec<Box<dyn FnOnce(&JoinRound) -> StepMovement>> = vec![
            Box::new(move |r| {
                StepMovement::to(
                    &ReserveBox,
                    Track {
                        request: a,
                        round: r.clone(),
                        kind: Kind::Ocr,
                        next: 1,
                    },
                )
            }),
            Box::new(move |r| {
                StepMovement::to(
                    &ReserveBox,
                    Track {
                        request: b,
                        round: r.clone(),
                        kind: Kind::Color,
                        next: 1,
                    },
                )
            }),
        ];
        Ok(StepDecision::go_to_many(
            JOIN.fork(ctx, branches, |r| StepMovement::to(&Finish, r))?,
        ))
    }
}
// dex:group group-id:digitization group-label:"Digitization"
// dex:explanation text:"Atomically decide whether a track may begin its next box."
#[derive(Default)]
struct ReserveBox;
impl Step for ReserveBox {
    type Input = Track;
    fn options(&self) -> StepOptions<Track> {
        StepOptions::new().execute_lock(STOP.lock())
    }
    fn execute(&self, ctx: &mut Context, track: Track) -> HandlerResult<StepDecision> {
        if STOP.get(ctx)?.unwrap_or(false) || track.next > track.request.boxes {
            let mut p = progress(track.kind).get_required(ctx)?;
            p.finished = true;
            p.stopped_early = p.done < track.request.boxes;
            progress(track.kind).set(ctx, p)?;
            return JOIN.end_branch(ctx, &track.round, ());
        }
        Ok(StepDecision::go_to(&ProcessBox, track))
    }
}
// dex:group group-id:digitization group-label:"Digitization"
// dex:explanation text:"Process one box and durably checkpoint its completion."
#[derive(Default)]
struct ProcessBox;
impl Step for ProcessBox {
    type Input = Track;
    fn execute(&self, ctx: &mut Context, mut track: Track) -> HandlerResult<StepDecision> {
        // These fixed-result stand-ins have no side effects. A real service must
        // deduplicate this stable key and reconcile uncertain outcomes on retry.
        let key = format!("{}:{:?}:{}", ctx.flow_id(), track.kind, track.next);
        fixed_service(&track.request.customer, track.kind, track.next, &key);
        let mut p = progress(track.kind).get_required(ctx)?;
        p.done = track.next;
        progress(track.kind).set(ctx, p)?;
        track.next += 1;
        if track.next > track.request.boxes {
            return Ok(StepDecision::go_to(&ReserveBox, track));
        }
        Ok(StepDecision::go_to(&Pause, track))
    }
}
fn fixed_service(_customer: &str, _kind: Kind, _box_number: u32, _idempotency_key: &str) -> bool {
    true
}
// dex:group group-id:digitization group-label:"Digitization"
// dex:explanation text:"Wait at least one minute between boxes or wake for stop."
#[derive(Default)]
struct Pause;
impl Step for Pause {
    type Input = Track;
    fn wait_for(&self, _: &mut Context, track: Track) -> HandlerResult<Wait> {
        let stop = match track.kind {
            Kind::Ocr => OCR_STOP.for_one(),
            Kind::Color => COLOR_STOP.for_one(),
        };
        Ok(Wait::any_of([
            Timer::by_duration(Duration::from_secs(60)),
            stop,
        ]))
    }
    fn execute(&self, _: &mut Context, track: Track) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&ReserveBox, track))
    }
}
// dex:group group-id:digitization group-label:"Digitization"
// dex:explanation text:"Finish once both tracks have reported their outcome."
#[derive(Default)]
struct Finish;
impl Step for Finish {
    type Input = JoinRound;
    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(JOIN.for_all_branches(&round)))
    }
    fn execute(&self, ctx: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        JOIN.branch_results(ctx, &round)?;
        Ok(StepDecision::graceful_complete(
            "digitization finished".to_string(),
        ))
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt::init();
    let args: Vec<String> = env::args().collect();
    let address = env::var("DEX_SERVER").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".dex-cache"),
        64 * 1024 * 1024,
        10000,
    )?)?);
    let registry = Registry::new().register(Digitization::default())?;
    let client = Client::try_new(
        registry.clone(),
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    match args.get(1).map(String::as_str) {
        Some("worker") => {
            let worker = Arc::new(Worker::try_new(registry, Arc::clone(&cache), WorkerOptions::new().server_address(&address).pull(PullWorkerOptions::new().max_concurrent_tasks(16)))?);
            let running = Arc::clone(&worker); let handle = thread::spawn(move || running.start());
            tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async { tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await })??;
            eprintln!("Worker registered; press Enter to stop");
            let mut line = String::new(); std::io::stdin().read_line(&mut line)?;
            worker.stop(); handle.join().map_err(|_| "worker panicked")??;
        }
        Some("start") if args.len() == 6 => {
            let boxes: u32 = args[5].parse()?;
            if !(1..=2000).contains(&boxes) || args[4].trim().is_empty() { return Err("customer required; boxes must be 1..=2000".into()); }
            let request = Start { customer: args[4].clone(), boxes };
            let options = StartFlowOptions::new().request_id(&args[3]).id_reuse_policy(IdReusePolicy::Disallow);
            let run = client.start_flow_with_options(&Digitization::default(), &args[2], request, options)?;
            println!("flow={} run={run}", args[2]);
        }
        Some("stop") if args.len() == 3 => { client.invoke_rpc_without_input(&args[2], STOP_DIGITIZATION)?; println!("stop requested"); }
        Some("status") if args.len() == 3 => {
            let (ocr, color, stop) = client.get_attributes(&args[2], (&*OCR, &*COLOR, &*STOP))?;
            println!("{}", serde_json::to_string_pretty(&serde_json::json!({"ocr": ocr, "color": color, "stop_requested": stop.unwrap_or(false)}))?);
        }
        _ => return Err("usage: worker | start FLOW_ID REQUEST_ID CUSTOMER BOXES | stop FLOW_ID | status FLOW_ID".into()),
    }
    cache.close()?;
    Ok(())
}
