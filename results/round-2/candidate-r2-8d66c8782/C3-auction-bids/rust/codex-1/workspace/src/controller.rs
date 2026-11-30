use crate::auction::{
    AuctionFlow, AuctionState, Bid, BidInput, BidReceipt, CHUNKS, END_AUCTION, PLACE_BID, STATE,
};
use dex_sdk::{Client, SdkResult, StartFlowOptions};
use serde::{Deserialize, Serialize};

pub struct AuctionController<'a> {
    pub client: &'a Client,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next: Option<String>,
}
impl AuctionController<'_> {
    pub fn start(&self, lot_id: &str, request_id: &str) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &AuctionFlow::default(),
            lot_id,
            (),
            StartFlowOptions::new()
                .request_id(request_id)
                .ignore_already_started(true),
        )
    }
    pub fn bid(&self, lot_id: &str, bidder: String, amount_cents: i64) -> SdkResult<BidReceipt> {
        self.client.invoke_rpc(
            lot_id,
            PLACE_BID,
            BidInput {
                bidder,
                amount_cents,
            },
        )
    }
    pub fn close(&self, lot_id: &str, note: String) -> SdkResult<()> {
        self.client.invoke_rpc(lot_id, END_AUCTION, note)
    }
    pub fn state(&self, lot_id: &str) -> SdkResult<Option<AuctionState>> {
        self.client
            .get_attributes(lot_id, (&*STATE,))
            .map(|(state,)| state)
    }
    pub fn page(
        &self,
        lot_id: &str,
        token: Option<u64>,
    ) -> Result<BidPage, Box<dyn std::error::Error>> {
        if token.is_some_and(|n| n == 0 || (n - 1) % 50 != 0) {
            return Err("invalid page token".into());
        }
        let key = token.map_or_else(|| "current".to_owned(), |n| format!("{n:020}"));
        let (state, chunk) = self
            .client
            .get_attributes(lot_id, (&*STATE, &CHUNKS.instance(&key)))?;
        let state = state.ok_or("auction is initializing")?;
        let newest_full_start = ((state.next_sequence - 1) / 50).saturating_sub(1) * 50 + 1;
        let oldest = newest_full_start.saturating_sub(39 * 50).max(1);
        let first = match token {
            Some(n) if n < oldest || n >= state.next_sequence => {
                return Err("page expired or not found".into());
            }
            Some(n) => n,
            None => ((state.next_sequence - 1) / 50) * 50 + 1,
        };
        let mut bids = chunk.unwrap_or_default();
        bids.reverse();
        let next = if first > oldest {
            Some(format!("{}", first - 50))
        } else {
            None
        };
        Ok(BidPage { bids, next })
    }
}
