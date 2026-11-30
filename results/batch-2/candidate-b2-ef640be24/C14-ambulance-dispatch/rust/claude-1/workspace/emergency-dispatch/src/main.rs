//! Controller: runs the Worker with fake services, reports an incident, and
//! prints what dispatchers see until the incident closes.
//!
//!   emergency-dispatch [INCIDENT_NUMBER] [ADDRESS]
//!
//! Needs a Dex Server (`dexcli dev`); DEX_SERVER_ADDRESS defaults to 127.0.0.1:8801.

use std::sync::Arc;
use std::time::Duration;

use emergency_dispatch::controller::IncidentController;
use emergency_dispatch::runtime::DexRuntime;
use emergency_dispatch::services::{FakeDispatchService, FakeGeocoding, FakeRoster, Services};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let mut args = std::env::args().skip(1);
    let incident_number = args.next().unwrap_or_else(|| "INC-1001".to_string());
    let address = args.next().unwrap_or_else(|| "1 Example Street, Exampleville".to_string());
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());

    let geocoding = Arc::new(FakeGeocoding::default());
    let roster = Arc::new(FakeRoster::default());
    let dispatch = Arc::new(FakeDispatchService::default());
    let services = Services {
        geocoding: geocoding.clone(),
        roster: roster.clone(),
        dispatch: dispatch.clone(),
    };

    let cache_directory = tempfile::tempdir_in(std::env::temp_dir())?;
    let runtime = DexRuntime::start(&server, cache_directory.path().to_path_buf(), services.clone())?;
    let controller = IncidentController::new(Arc::clone(&runtime.client), services);

    let run_id = controller.report_incident(&incident_number, &address)?;
    println!("reported {incident_number} (run {run_id})");
    let status = controller.wait_until_closed(&incident_number, Duration::from_secs(120))?;
    if let Some(view) = controller.read_incident(&incident_number)? {
        println!("{}", serde_json::to_string_pretty(&view)?);
    }
    println!("flow status: {status:?}");
    println!("geocoding requests still open: {:?}", geocoding.open_requests());
    println!("stations still holding a crew: {:?}", roster.held_stations());
    println!("dispatch calls: {:?}", dispatch.dispatched());
    runtime.stop();
    Ok(())
}
