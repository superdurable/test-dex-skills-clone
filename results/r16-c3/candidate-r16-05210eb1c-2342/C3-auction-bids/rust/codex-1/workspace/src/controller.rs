use std::thread;
use std::time::Duration;

use dex_sdk::{
    Client, IdReusePolicy, Rpc, RpcInvokeOptions, SdkError, SdkResult, StartFlowOptions, Value,
};
use uuid::Uuid;

use crate::auction::{
    AUCTION, AuctionFlow, AuctionState, AuctionStatus, BIDS, BidPage, BidReply, BidRequest,
    CLOSE_AUCTION, CloseReply, Ending, GET_STATUS, LIST_BIDS, LotStatus, PLACE_BID, deadline_ms,
    now_ms, page_start,
};

pub struct Controller<'a> {
    client: &'a Client,
}

impl<'a> Controller<'a> {
    pub fn new(client: &'a Client) -> Self {
        Self { client }
    }

    pub fn start(&self, lot: &str) -> SdkResult<String> {
        self.start_at_deadline(lot, deadline_ms(now_ms()))
    }

    pub(crate) fn start_at_deadline(&self, lot: &str, deadline: u64) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &AuctionFlow::default(),
            lot,
            (),
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::Disallow)
                .initial_attribute(&AUCTION, AuctionState::open(deadline)),
        )
    }

    pub fn bid(&self, lot: &str, bid: BidRequest, request_id: &str) -> SdkResult<BidReply> {
        if let Some(rejection) = bid.rejection() {
            return Ok(rejection);
        }
        self.mutate(lot, PLACE_BID, bid, request_id)
            .or_else(|error| self.closed_outcome(lot, error, |ending| BidReply::Ended { ending }))
    }

    pub fn close(&self, lot: &str, note: String, request_id: &str) -> SdkResult<CloseReply> {
        self.mutate(lot, CLOSE_AUCTION, note, request_id)
            .or_else(|error| {
                self.closed_outcome(lot, error, |ending| CloseReply::AlreadyEnded { ending })
            })
    }

    pub fn status(&self, lot: &str) -> SdkResult<AuctionStatus> {
        self.client.invoke_rpc_without_input(lot, GET_STATUS)
    }

    pub fn bids(&self, lot: &str, before: Option<u64>) -> SdkResult<BidPage> {
        // Pin the page to an upper sequence before selecting the instances to load.
        let count = self.status(lot)?.accepted_count;
        let through = before.map_or(count, |seq| count.min(seq.saturating_sub(1)));
        let options = (page_start(through)..=through)
            .fold(RpcInvokeOptions::new(), |options, seq| {
                options.load_attribute_map_instance(BIDS.load(seq.to_string()))
            });
        self.client
            .invoke_rpc_with_options(lot, LIST_BIDS, through, options)
    }

    fn mutate<I: Value + Clone, O: Value>(
        &self,
        lot: &str,
        rpc: Rpc<I, O>,
        input: I,
        request_id: &str,
    ) -> SdkResult<O> {
        let options = RpcInvokeOptions::new().request_id(request_id);
        let mut backoff_ms = 10;
        loop {
            match self
                .client
                .invoke_rpc_with_options(lot, rpc, input.clone(), options.clone())
            {
                Err(SdkError::RpcLockConflict { .. }) => {
                    let jitter = u64::from(Uuid::new_v4().as_bytes()[0]) % backoff_ms;
                    thread::sleep(Duration::from_millis(backoff_ms + jitter));
                    backoff_ms = (backoff_ms * 2).min(500);
                }
                result => return result,
            }
        }
    }

    fn closed_outcome<O>(
        &self,
        lot: &str,
        error: SdkError,
        reply: impl FnOnce(Ending) -> O,
    ) -> SdkResult<O> {
        if matches!(
            error,
            SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }
        ) && let Ok(AuctionStatus {
            lot: LotStatus::Ended { ending },
            ..
        }) = self.status(lot)
        {
            return Ok(reply(ending));
        }
        Err(error)
    }
}
