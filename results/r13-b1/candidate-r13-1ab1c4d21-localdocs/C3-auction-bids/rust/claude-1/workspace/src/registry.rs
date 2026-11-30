use crate::lot::LotFlow;
use dex_sdk::{Registry, SdkResult};

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(LotFlow::default())
}
