use dex_sdk::{Registry, SdkResult};

use crate::orders::flow::PrintOrderFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrintOrderFlow::default())
}
