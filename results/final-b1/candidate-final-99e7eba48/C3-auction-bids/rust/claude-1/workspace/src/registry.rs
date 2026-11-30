use dex_sdk::{Registry, SdkResult};

use crate::auction::flow::LotAuctionFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(LotAuctionFlow::default())
}
