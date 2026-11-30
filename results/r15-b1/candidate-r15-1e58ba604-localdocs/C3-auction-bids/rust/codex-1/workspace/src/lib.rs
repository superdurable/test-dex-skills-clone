pub mod controller;
pub mod flow;

use dex_sdk::{Registry, SdkResult};
use flow::AuctionFlow;

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(AuctionFlow::default())
}

#[cfg(test)]
mod verification;
