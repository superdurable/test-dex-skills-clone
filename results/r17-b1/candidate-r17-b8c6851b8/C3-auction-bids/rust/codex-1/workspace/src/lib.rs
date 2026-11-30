mod auction;
mod controller;

pub use auction::{Bid, BidPage, BidReply, BidRequest, CloseReply, Outcome, Status};
pub use controller::AuctionController;

use dex_sdk::{Registry, SdkResult};

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(auction::AuctionFlow::default())
}
