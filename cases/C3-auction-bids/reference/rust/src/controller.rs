//! A minimal controller: open a lot, place bids, end it, read a bid page, and read its status.

use std::sync::Arc;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, GrpcCode, Registry, SdkError, SdkResult,
};
use serde::{Deserialize, Serialize};

use crate::flow::{
    chunk_token, AuctionLotFlow, Bid, EndAuctionInput, PlaceBidInput, BID_CHUNKS,
    CURRENT_CHUNK, END_AUCTION, LOT_STATE, PLACE_BID,
};

pub fn auction_lot_flow_id(lot_id: &str) -> String {
    format!("auction-lot-{lot_id}")
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BidPage {
    pub page_token: String,
    pub bids: Vec<Bid>,
    pub next_page_token: String,
}

pub use crate::flow::LotView;

pub struct AuctionLotController {
    client: Client,
    flow: AuctionLotFlow,
}

impl AuctionLotController {
    pub fn new(client: Client, flow: AuctionLotFlow) -> Self {
        Self { client, flow }
    }

    /// Opens one auction per lot; a repeated open starts nothing new.
    pub fn open_lot(&self, lot_id: &str) -> SdkResult<String> {
        let flow_id = auction_lot_flow_id(lot_id);
        match self.client.start_flow(&self.flow, &flow_id, ()) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(flow_id),
            Err(error) => Err(error),
        }
    }

    /// Places a bid; an invalid bid returns the Worker's refusal as an error.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_usd: f64) -> SdkResult<()> {
        let bid = PlaceBidInput {
            bidder: bidder.to_string(),
            amount_usd,
        };
        let flow_id = auction_lot_flow_id(lot_id);
        let mut delay_ms = 50;
        loop {
            match self.client.invoke_rpc(&flow_id, PLACE_BID, bid.clone()) {
                Err(SdkError::Service { service })
                    if service.code() == GrpcCode::ResourceExhausted
                        && service.detail().contains("limits.maxChannelMessages") =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                    delay_ms = (delay_ms * 2).min(1000);
                }
                result => return result,
            }
        }
    }

    pub fn end_auction(&self, lot_id: &str, note: &str) -> SdkResult<()> {
        let input = EndAuctionInput {
            note: note.to_string(),
        };
        self.client.invoke_rpc(&auction_lot_flow_id(lot_id), END_AUCTION, input)
    }

    /// Reads one page newest first; "" means the newest page, and a dropped page is empty.
    pub fn read_bid_page(&self, lot_id: &str, page_token: &str) -> SdkResult<BidPage> {
        let flow_id = auction_lot_flow_id(lot_id);
        let instance = if page_token.is_empty() { CURRENT_CHUNK } else { page_token };
        let (state, chunk) = self
            .client
            .get_attributes(&flow_id, (&*LOT_STATE, &BID_CHUNKS.instance(instance)))?;
        let Some(state) = state else {
            return Ok(empty_page(page_token));
        };
        let older_index = if instance == CURRENT_CHUNK {
            state.current_chunk_index.checked_sub(1)
        } else {
            let index = instance.parse::<u64>().map_err(|_| SdkError::InvalidArgument {
                message: format!("invalid page token \"{page_token}\""),
            })?;
            if index < state.oldest_kept_chunk {
                return Ok(empty_page(page_token));
            }
            index.checked_sub(1)
        };
        let next_page_token = older_index
            .filter(|index| *index >= state.oldest_kept_chunk)
            .map(chunk_token)
            .unwrap_or_default();
        let mut bids = chunk.unwrap_or_default().bids;
        bids.reverse();
        Ok(BidPage {
            page_token: page_token.to_string(),
            bids,
            next_page_token,
        })
    }

    /// Reads whether the lot is open or ended, and how it ended.
    pub fn read_lot(&self, lot_id: &str) -> SdkResult<LotView> {
        let flow_id = auction_lot_flow_id(lot_id);
        match self.client.describe_flow(&flow_id)?.status {
            FlowStatus::Completed => self.client.wait_for_flow(&flow_id)?.single_output(),
            status => Ok(LotView {
                status: match status {
                    FlowStatus::Running => "open".to_owned(),
                    other => format!("{other:?}").to_lowercase(),
                },
                closing_note: None,
            }),
        }
    }
}

fn empty_page(page_token: &str) -> BidPage {
    BidPage {
        page_token: page_token.to_string(),
        bids: Vec::new(),
        next_page_token: String::new(),
    }
}

pub fn new_auction_lot_controller(
    server_address: &str,
) -> Result<AuctionLotController, Box<dyn std::error::Error>> {
    let registry = Registry::new().register(AuctionLotFlow::default())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/auction-lots",
        1 << 28,
        0,
    )?)?);
    let client = Client::new(
        registry,
        cache,
        ClientOptions::new().server_address(server_address),
    );
    Ok(AuctionLotController::new(client, AuctionLotFlow::default()))
}
