use dex_sdk::{Registry, SdkResult};

use crate::account::AccountFlow;
use crate::deps::ClientHandle;
use crate::submission::SubmissionFlow;
use crate::translation::TranslationJobFlow;

/// Builds the Registry. Pass an empty handle when building the Registry for the Client itself.
pub fn create_registry(client: ClientHandle) -> SdkResult<Registry> {
    Registry::new()
        .register(AccountFlow::new(client.clone()))?
        .register(SubmissionFlow::new(client.clone()))?
        .register(TranslationJobFlow::new(client))
}
