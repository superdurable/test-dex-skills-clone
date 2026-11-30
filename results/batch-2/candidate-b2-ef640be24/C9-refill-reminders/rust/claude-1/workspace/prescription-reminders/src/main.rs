//! Demo: runs against a local Dex Server (`dexcli dev`), default 127.0.0.1:8801.
use std::time::Duration;

use prescription_reminders::controller::ReminderController;
use prescription_reminders::reminders::flow::ReminderRequest;
use prescription_reminders::runtime::DexRuntime;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = tempfile::tempdir()?;
    let runtime = DexRuntime::start(&address, cache.path().to_path_buf())?;
    let controller = ReminderController::new(runtime.client.clone());

    controller.start_reminders(ReminderRequest {
        prescription_id: "rx-demo".into(),
        patient_phone: "+49 30 0000000".into(),
        message: "Time to refill your prescription.".into(),
        first_reminder_at: "2026-12-01 09:00 Europe/Berlin".into(),
    })?;
    std::thread::sleep(Duration::from_secs(1));
    println!("{:?}", controller.get_state("rx-demo")?);
    println!("ended by {:?}", controller.report_stop_reply("rx-demo")?);
    println!("{:?}", controller.get_state("rx-demo")?);
    Ok(())
}
