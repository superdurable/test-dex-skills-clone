pub mod auction;
pub mod controller;

use dex_sdk::{Registry, SdkResult};

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(auction::AuctionFlow::default())
}

#[cfg(test)]
mod live_tests;
