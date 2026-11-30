//! Document translation on Dex: per-document translation jobs, per-vendor-account
//! intake with at most 25 running and 500 waiting, and durable submissions.

pub mod account;
pub mod model;
pub mod submission;
pub mod translation;

use std::sync::Arc;

use dex_sdk::{Client, Registry, SdkResult};

pub use account::AccountFlow;
pub use submission::SubmissionFlow;
pub use translation::TranslationFlow;

/// Registry for the Client (Flows without injected dependencies).
pub fn create_client_registry() -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationFlow::default())?
        .register(AccountFlow::default())?
        .register(SubmissionFlow::default())
}

/// Registry for the Worker: Steps that start other Flows get the Client.
pub fn create_worker_registry(client: Arc<Client>, vendor_url: String) -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationFlow::new(vendor_url))?
        .register(AccountFlow::new(Arc::clone(&client)))?
        .register(SubmissionFlow::new(client))
}
