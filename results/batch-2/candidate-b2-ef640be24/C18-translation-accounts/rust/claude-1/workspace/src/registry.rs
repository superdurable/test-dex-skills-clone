use dex_sdk::{Registry, SdkResult};

use crate::account::AccountFlow;
use crate::deps::Deps;
use crate::submission::SubmissionFlow;
use crate::translation::TranslationJobFlow;

pub fn create_registry(deps: Deps) -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationJobFlow::new(deps.clone()))?
        .register(SubmissionFlow::new(deps.clone()))?
        .register(AccountFlow::new(deps))
}
