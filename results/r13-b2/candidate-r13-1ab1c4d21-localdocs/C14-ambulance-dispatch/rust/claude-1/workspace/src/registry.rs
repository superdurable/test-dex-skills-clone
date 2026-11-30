use crate::dispatch::flow::IncidentDispatchFlow;
use dex_sdk::{Registry, SdkResult};

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(IncidentDispatchFlow::default())
}
