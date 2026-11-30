//! Exercises the limits with a vendor whose translations never finish:
//! 25 run, the rest wait, closing hands the waiting ones back.
use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use translation_service::controller::TranslationController;
use translation_service::model::{account_for_customer, Document};
use translation_service::runtime::DexRuntime;
use translation_service::vendor::{Vendor, VendorError, VendorJobState};

struct NeverFinishes;
impl Vendor for NeverFinishes {
    fn submit_translation(&self, a: &str, k: &str, _d: &Document) -> Result<String, VendorError> {
        Ok(format!("{a}-{k}"))
    }
    fn translation_state(&self, _j: &str) -> Result<VendorJobState, VendorError> {
        Ok(VendorJobState::Running)
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let runtime = DexRuntime::start(
        &std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string()),
        std::env::temp_dir().join("translation-limits-cache"),
        Arc::new(NeverFinishes),
    )
    .await?;
    let controller = TranslationController::new(Arc::clone(&runtime.client));
    let result = tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let customer = "limits-customer";
        let account = account_for_customer(customer);
        let mut numbers = Vec::new();
        for _ in 0..30 {
            numbers.push(controller.submit_document(customer, Document::default())?);
        }
        sleep(Duration::from_secs(25));
        println!("30 submitted: {:?}", controller.account_overview(&account)?);
        println!("close: {:?}", controller.close_account_intake(&account)?);
        sleep(Duration::from_secs(10));
        println!("closed: {:?}", controller.account_overview(&account)?);
        println!("last submission: {:?}", controller.submission_status(&numbers[29])?);
        sleep(Duration::from_secs(40));
        println!("after re-offers: {:?}", controller.account_overview(&account)?);
        println!("last submission: {:?}", controller.submission_status(&numbers[29])?);
        Ok(())
    })
    .await?;
    tokio::task::spawn_blocking(move || runtime.shutdown()).await?;
    result.map_err(|e| e as Box<dyn std::error::Error>)
}
