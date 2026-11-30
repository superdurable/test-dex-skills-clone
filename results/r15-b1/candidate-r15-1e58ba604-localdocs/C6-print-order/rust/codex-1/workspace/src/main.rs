mod controller;
mod flow;

use std::{env, path::PathBuf, sync::Arc};

use controller::AppResult;
use dex_sdk::{BlobCache, BlobCacheConfig, Registry};
use flow::PhotoPrintOrder;

const USAGE: &str =
    "Usage: photo-print-shop <worker | submit <order.json|-> | status <order-number>>";

fn main() -> std::process::ExitCode {
    if let Err(error) = run() {
        eprintln!("{error}");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

fn run() -> AppResult<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (command, input) = match args.as_slice() {
        [command] if command == "worker" => (command.as_str(), ""),
        [command, input] if matches!(command.as_str(), "submit" | "status") => {
            (command.as_str(), input.as_str())
        }
        [flag] if matches!(flag.as_str(), "--help" | "-h") => {
            println!("{USAGE}");
            return Ok(());
        }
        _ => return Err(USAGE.into()),
    };

    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_max_level(tracing_subscriber::filter::LevelFilter::WARN)
        .init();

    let address = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_owned());
    let service_base =
        env::var("DEX_TEST_SERVICES_URL").map_err(|_| "set DEX_TEST_SERVICES_URL")?;
    let flow = PhotoPrintOrder::new(&service_base)?;
    let registry = Registry::new().register(flow.clone())?;

    let cache_parent = PathBuf::from(".dex-local");
    std::fs::create_dir_all(&cache_parent)?;
    let cache_dir = tempfile::Builder::new()
        .prefix("cache-")
        .tempdir_in(cache_parent)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path(),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = match command {
        "worker" => controller::run_worker(registry, Arc::clone(&cache), &address),
        "submit" => controller::submit(registry, Arc::clone(&cache), &address, &flow, input),
        "status" => controller::status(registry, Arc::clone(&cache), &address, &flow, input),
        _ => unreachable!(),
    };
    let cleanup = cache.close();
    result?;
    cleanup?;
    Ok(())
}
