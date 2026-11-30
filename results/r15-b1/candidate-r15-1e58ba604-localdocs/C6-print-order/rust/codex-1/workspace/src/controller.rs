use std::{
    fs::File,
    io::{self, BufReader},
    sync::Arc,
    thread,
    time::Duration,
};

use dex_sdk::{
    BlobCache, Client, ClientOptions, Flow, FlowStatus, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use serde::Serialize;
use tokio::{signal, sync::oneshot, time::timeout};

use crate::flow::{
    FAILED_PHOTOS, FailedPhoto, MAX_PHOTOS, PACKING_SUMMARY, PackingSummary, PhotoPrintOrder,
    PrintOrder,
};

pub type AppResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Serialize)]
struct AcceptedOrder<'a> {
    order_number: &'a str,
    run_id: String,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum OrderState {
    Rendering,
    Ready { packing_summary: PackingSummary },
    Failed { failed_photos: Vec<FailedPhoto> },
    Canceled,
    Terminated,
}

#[derive(Serialize)]
struct OrderView<'a> {
    order_number: &'a str,
    run_id: String,
    #[serde(flatten)]
    state: OrderState,
}

pub fn submit(
    registry: Registry,
    cache: Arc<BlobCache>,
    address: &str,
    flow: &PhotoPrintOrder,
    source: &str,
) -> AppResult<()> {
    let order: PrintOrder = if source == "-" {
        serde_json::from_reader(io::stdin().lock())?
    } else {
        serde_json::from_reader(BufReader::new(File::open(source)?))?
    };
    order.validate()?;

    let client = Client::try_new(
        registry,
        cache,
        ClientOptions::new().server_address(address),
    )?;
    let order_number = order.order_number.clone();
    let run_id = client.start_flow(flow, &order_number, order)?;
    print_json(&AcceptedOrder {
        order_number: &order_number,
        run_id,
    })
}

pub fn status(
    registry: Registry,
    cache: Arc<BlobCache>,
    address: &str,
    flow: &PhotoPrintOrder,
    order_number: &str,
) -> AppResult<()> {
    let client = Client::try_new(
        registry,
        cache,
        ClientOptions::new().server_address(address),
    )?;
    let info = client.describe_flow(order_number)?;
    if info.flow_type != flow.flow_type() {
        return Err(format!("{order_number:?} does not identify a photo print order").into());
    }

    let state = match info.status {
        FlowStatus::Running => OrderState::Rendering,
        FlowStatus::Completed => {
            let (summary,) = client.get_attributes(order_number, (&*PACKING_SUMMARY,))?;
            OrderState::Ready {
                packing_summary: summary.ok_or("completed order is missing its packing summary")?,
            }
        }
        FlowStatus::Failed | FlowStatus::ServerSideTimeoutInternalOnly => {
            let (failures,) = client.get_attributes(order_number, (&*FAILED_PHOTOS,))?;
            OrderState::Failed {
                failed_photos: failures.unwrap_or_default(),
            }
        }
        FlowStatus::Canceled => OrderState::Canceled,
        FlowStatus::Terminated => OrderState::Terminated,
    };
    print_json(&OrderView {
        order_number,
        run_id: info.run_id,
        state,
    })
}

fn print_json(value: &impl Serialize) -> AppResult<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

pub fn run_worker(registry: Registry, cache: Arc<BlobCache>, address: &str) -> AppResult<()> {
    // Reserve an additional slot for dispatch and finalization when all renders are active.
    let slots = MAX_PHOTOS + 1;
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(slots)
                .min_open_slots(slots)
                .reserved_rpc_tasks(0),
        ),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut sigterm = {
        let _guard = runtime.enter();
        signal::unix::signal(signal::unix::SignalKind::terminate())?
    };

    let running = Arc::clone(&worker);
    let (finished, completion) = oneshot::channel();
    let thread = thread::Builder::new()
        .name("dex-worker".to_owned())
        .spawn(move || {
            let result = running.start();
            let _ = finished.send(());
            result
        })?;

    let lifecycle: AppResult<()> = runtime.block_on(async {
        timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
        eprintln!("Photo print worker registered with Dex at {address}");
        tokio::select! {
            result = signal::ctrl_c() => result?,
            _ = sigterm.recv() => {},
            _ = completion => {},
        }
        Ok(())
    });

    worker.stop();
    thread.join().map_err(|_| "Dex Worker thread panicked")??;
    lifecycle
}
