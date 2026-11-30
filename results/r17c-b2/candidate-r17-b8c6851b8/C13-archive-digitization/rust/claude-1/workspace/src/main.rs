use std::path::PathBuf;

use archive_digitization::runtime::*;

fn usage() -> ! {
    eprintln!("usage: archive worker | start <collection> <boxes> | stop <collection> | status <collection>\n\
               env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL, ARCHIVE_CACHE_DIR");
    std::process::exit(2)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = PathBuf::from(std::env::var("ARCHIVE_CACHE_DIR").unwrap_or_else(|_| ".archive-cache".into()));
    let cmd = args.first().map(String::as_str).unwrap_or_else(|| usage());
    match cmd {
        "worker" => {
            if std::env::var("DEX_TEST_SERVICES_URL").is_err() {
                return Err("DEX_TEST_SERVICES_URL must be set".into());
            }
            let runtime = Runtime::start(&server, cache.join("worker"), true)?;
            tracing::info!("worker ready");
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            rt.block_on(async {
                let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = async { match term.as_mut() { Some(t) => { t.recv().await; } None => std::future::pending().await } } => {}
                }
            });
            runtime.shutdown();
        }
        "start" | "stop" | "status" => {
            let collection = args.get(1).unwrap_or_else(|| usage());
            let runtime = Runtime::start(&server, cache.join("client"), false)?;
            match cmd {
                "start" => {
                    let boxes: u32 = args.get(2).and_then(|b| b.parse().ok()).unwrap_or_else(|| usage());
                    let run = start_digitization(&runtime.client, collection, boxes)?;
                    println!("started run {run}");
                }
                "stop" => println!("{}", if stop_digitization(&runtime.client, collection)? { "stop requested" } else { "already ended" }),
                _ => {
                    let s = read_status(&runtime.client, collection)?;
                    println!("{}", serde_json::to_string_pretty(&s)?);
                }
            }
            runtime.shutdown();
        }
        _ => usage(),
    }
    Ok(())
}
