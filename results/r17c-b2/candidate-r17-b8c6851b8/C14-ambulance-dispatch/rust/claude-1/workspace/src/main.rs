use ambulance_dispatch::{controller, runtime::DexRuntime};
use std::time::Duration;

// Usage:
//   dispatch worker                       run the Worker until killed
//   dispatch start <incident> <address>   start an incident
//   dispatch state <incident>             print the incident state as JSON
//   dispatch run <incident> <address>     Worker + start + wait + print state
// DEX_SERVER_ADDRESS selects the Dex Server (default 127.0.0.1:8801).
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().collect();
    let addr = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = std::env::temp_dir().join(format!("dispatch-cache-{}", std::process::id()));
    let cmd: String = args.get(1).cloned().unwrap_or_default();
    let cmd_ref = cmd.clone();
    let mut rt = DexRuntime::start(&addr, cache.clone(), matches!(cmd.as_str(), "worker" | "run")).await?;
    let client = rt.client.clone();
    let out: Result<(), String> = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let e = |x: dex_sdk::SdkError| x.to_string();
        match (cmd_ref.as_str(), args.get(2), args.get(3)) {
            ("worker", _, _) => loop {
                std::thread::sleep(Duration::from_secs(3600));
            },
            ("start", Some(i), Some(a)) => {
                println!("run id: {}", controller::start_incident(&client, i, a).map_err(e)?);
            }
            ("state", Some(i), _) => {
                println!("{}", serde_json::to_string_pretty(&controller::get_state(&client, i).map_err(e)?).unwrap());
            }
            ("run", Some(i), Some(a)) => {
                controller::start_incident(&client, i, a).map_err(e)?;
                let s = controller::wait_for_close(&client, i, Duration::from_secs(600)).map_err(e)?;
                println!("{}", serde_json::to_string_pretty(&s).unwrap());
            }
            _ => eprintln!("usage: dispatch worker | start <incident> <address> | state <incident> | run <incident> <address>"),
        }
        Ok(())
    })
    .await?;
    rt.stop();
    let _ = std::fs::remove_dir_all(cache);
    if let Err(e) = out {
        eprintln!("{e}");
        std::process::exit(1);
    }
    std::process::exit(0);
}
