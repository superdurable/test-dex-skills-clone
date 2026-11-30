//! Controller CLI.
//!
//!   rx_reminders serve                                  run the Worker (blocks)
//!   rx_reminders start <rx-id> <phone> "<local time>"   e.g. "2026-12-01 09:00 Europe/Berlin"
//!   rx_reminders refill <rx-id>
//!   rx_reminders stop <rx-id>                           patient replied STOP
//!   rx_reminders status <rx-id>
//!
//! Server address: DEX_SERVER_ADDRESS (default 127.0.0.1:8801; use what `dexcli dev` prints).

use std::sync::Arc;
use std::time::Duration;

use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions};
use rx_reminders::registry::create_registry;
use rx_reminders::reminders::controller::ReminderController;
use rx_reminders::reminders::flow::ReminderRequest;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_dir = std::env::temp_dir().join(format!("rx-reminders-cache-{}", std::process::id()));
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(&cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let registry = create_registry()?;

    let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["serve"] => {
            let worker = Arc::new(Worker::try_new(
                registry,
                Arc::clone(&cache),
                WorkerOptions::new()
                    .server_address(&server)
                    .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
            )?);
            let running = Arc::clone(&worker);
            let handle = std::thread::spawn(move || running.start());
            tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            })??;
            println!("worker ready on {server}");
            handle.join().expect("worker thread panicked")?;
            Ok(())
        }
        other => {
            let client = Client::try_new(registry, Arc::clone(&cache), ClientOptions::new().server_address(&server))?;
            let controller = ReminderController { client: &client };
            match other {
                ["start", id, phone, local_time] => {
                    let flow_id = controller.start_reminders(ReminderRequest {
                        prescription_id: id.to_string(),
                        patient_phone: phone.to_string(),
                        first_reminder_local: local_time.to_string(),
                    })?;
                    println!("started {flow_id}");
                    Ok(())
                }
                ["refill", id] => Ok(println!("{:?}", controller.record_refill(id)?)),
                ["stop", id] => Ok(println!("{:?}", controller.record_patient_stop(id)?)),
                ["status", id] => Ok(println!("{:#?}", controller.get_state(id)?)),
                _ => Err("usage: serve | start <id> <phone> <local time> | refill <id> | stop <id> | status <id>".into()),
            }
        }
    };
    cache.close()?;
    std::fs::remove_dir_all(&cache_dir).ok();
    result
}
