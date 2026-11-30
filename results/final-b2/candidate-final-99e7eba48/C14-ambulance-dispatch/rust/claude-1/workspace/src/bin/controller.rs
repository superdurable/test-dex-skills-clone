//! Command-line controller.
//!
//!   controller serve                      run the Worker (the process itself)
//!   controller report <number> <address>  action: report an incident
//!   controller retry-dispatch <number>    action: retry a stuck dispatch
//!   controller state <number>             read the incident state
//!   controller demo                       run Worker + one incident with fixed services

use emergency_dispatch::controller::{Controller, DEFAULT_SERVER_ADDRESS};
use emergency_dispatch::services::Services;
use std::time::Duration;

fn main() {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| DEFAULT_SERVER_ADDRESS.to_string());
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Err(e) = run(&server, &args) {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn run(server: &str, args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let arg = |i: usize| args.get(i).map(String::as_str).ok_or("missing argument");
    match arg(0)? {
        "serve" => {
            let _controller = Controller::start(server, Services::fixed())?;
            println!("worker running against {server}; Ctrl-C to stop");
            loop {
                std::thread::sleep(Duration::from_secs(3600));
            }
        }
        "report" => {
            let controller = Controller::connect_client_only(server)?;
            println!("started {}", controller.report_incident(arg(1)?, arg(2)?)?);
        }
        "retry-dispatch" => {
            let controller = Controller::connect_client_only(server)?;
            controller.retry_dispatch(arg(1)?)?;
            println!("retry requested");
        }
        "state" => {
            let controller = Controller::connect_client_only(server)?;
            println!("{}", serde_json::to_string_pretty(&controller.incident_state(arg(1)?)?)?);
        }
        "demo" => {
            let controller = Controller::start(server, Services::fixed())?;
            let number = arg(1).unwrap_or("demo-1");
            controller.report_incident(number, "Dam 1, Amsterdam")?;
            let (status, state) = controller.wait_until_finished(number, Duration::from_secs(60))?;
            println!("{status:?}\n{}", serde_json::to_string_pretty(&state)?);
            controller.shutdown();
        }
        _ => return Err("unknown command".into()),
    }
    Ok(())
}
