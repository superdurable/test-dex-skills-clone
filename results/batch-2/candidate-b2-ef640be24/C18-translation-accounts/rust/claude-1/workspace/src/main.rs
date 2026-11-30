//! Minimal controller binary: starts the process, triggers every user action, reads state.
//! Needs a Dex Server, e.g. `dexcli dev`.

use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use translation_service::controller::TranslationController;
use translation_service::model::{account_for_customer, Document};
use translation_service::runtime::DexRuntime;
use translation_service::vendor::FixedVendor;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let cache_dir = std::env::temp_dir().join("translation-service-cache");
    let runtime = DexRuntime::start(&server, cache_dir, Arc::new(FixedVendor)).await?;
    let controller = Arc::new(TranslationController::new(Arc::clone(&runtime.client)));

    let c = Arc::clone(&controller);
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let document = Document {
            name: "contract.txt".into(),
            source_language: "de".into(),
            target_language: "en".into(),
            text: "Guten Tag".into(),
        };
        // 1. Submit: the customer gets a submission number at once.
        let customer = "customer-17";
        let submission_no = c.submit_document(customer, document.clone())?;
        println!("submission {submission_no} -> account {}", account_for_customer(customer));
        sleep(Duration::from_secs(5));
        // 2. Read: submission, translation job, accounts.
        println!("submission status: {:?}", c.submission_status(&submission_no)?);
        println!("translation: {:?}", c.translation_status(&submission_no)?);
        for overview in c.all_account_overviews()? {
            println!("{overview:?}");
        }
        // 3. Operations close the account's intake; a later document opens it again.
        let account = account_for_customer(customer);
        println!("close: {:?}", c.close_account_intake(&account)?);
        sleep(Duration::from_secs(5));
        println!("after close: {:?}", c.account_overview(&account)?);
        let again = c.submit_document(customer, document)?;
        sleep(Duration::from_secs(5));
        println!("reopened: {:?}", c.account_overview(&account)?);
        println!("second submission: {:?}", c.submission_status(&again)?);
        Ok(())
    })
    .await?;
    drop(controller);
    tokio::task::spawn_blocking(move || runtime.shutdown()).await?;
    outcome.map_err(|e| e as Box<dyn std::error::Error>)
}
