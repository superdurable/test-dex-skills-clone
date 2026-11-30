use std::thread;
use std::time::Duration;

use dex_sdk::{
    Client, GrpcCode, IdReusePolicy, Rpc, RpcInvokeOptions, SdkError, SdkResult, StartFlowOptions,
    Value,
};

use crate::auction::{
    AuctionFlow, AuctionState, BIDS, BidPage, BidReply, BidRequest, CLOSE_AUCTION, CloseReply,
    GET_BIDS, GET_STATUS, IDLE_PERIOD_MS, OpenAuction, PLACE_BID, STATE, Status, page_start,
};

pub struct AuctionController<'a> {
    client: &'a Client,
}

impl<'a> AuctionController<'a> {
    pub fn new(client: &'a Client) -> Self {
        Self { client }
    }

    pub fn start(&self, lot_id: &str, request_id: &str) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &AuctionFlow::default(),
            lot_id,
            OpenAuction {},
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::Disallow)
                .request_id(format!("start/{request_id}"))
                .ignore_already_started(true)
                .initial_attribute(&STATE, AuctionState::new(IDLE_PERIOD_MS)),
        )
    }

    pub fn bid(&self, lot_id: &str, request_id: &str, request: BidRequest) -> SdkResult<BidReply> {
        if let Some(reason) = request.rejection() {
            return Ok(BidReply::Refused {
                reason: reason.into(),
            });
        }
        match self.mutate(lot_id, PLACE_BID, request, format!("bid/{request_id}")) {
            Err(error) if no_active_run(&error) => match self.status(lot_id)?.into_outcome() {
                Some(outcome) => Ok(BidReply::AuctionEnded { outcome }),
                None => Err(error),
            },
            reply => reply,
        }
    }

    pub fn close(&self, lot_id: &str, request_id: &str, note: String) -> SdkResult<CloseReply> {
        match self.mutate(lot_id, CLOSE_AUCTION, note, format!("close/{request_id}")) {
            Err(error) if no_active_run(&error) => match self.status(lot_id)?.into_outcome() {
                Some(outcome) => Ok(CloseReply::AlreadyEnded { outcome }),
                None => Err(error),
            },
            reply => reply,
        }
    }

    pub fn status(&self, lot_id: &str) -> SdkResult<Status> {
        self.client.invoke_rpc_without_input(lot_id, GET_STATUS)
    }

    pub fn bids(&self, lot_id: &str, before: Option<u64>) -> SdkResult<BidPage> {
        let newest = self.status(lot_id)?.total_accepted();
        let through = before.map_or(newest, |sequence| sequence.saturating_sub(1).min(newest));
        let mut options = RpcInvokeOptions::new();
        for sequence in page_start(through)..=through {
            options = options.load_attribute_map_instance(BIDS.load(sequence.to_string()));
        }
        self.client
            .invoke_rpc_with_options(lot_id, GET_BIDS, through, options)
    }

    fn mutate<I: Value + Clone, O: Value>(
        &self,
        lot_id: &str,
        rpc: Rpc<I, O>,
        input: I,
        request_id: String,
    ) -> SdkResult<O> {
        let mut backoff = Duration::from_millis(10);
        let mut transport_retries = 0;
        loop {
            let result = self.client.invoke_rpc_with_options(
                lot_id,
                rpc,
                input.clone(),
                RpcInvokeOptions::new().request_id(&request_id),
            );
            match result {
                Err(SdkError::RpcLockConflict { .. }) => {}
                Err(ref error)
                    if transport_retries < 2
                        && matches!(
                            error.service_error().map(|service| service.code()),
                            Some(GrpcCode::Unavailable | GrpcCode::DeadlineExceeded)
                        ) =>
                {
                    transport_retries += 1;
                }
                _ => return result,
            }

            // Jitter spreads retries from callers that lost the same lock race.
            let jitter_ms = u64::from(uuid::Uuid::new_v4().as_bytes()[0]) % 30;
            thread::sleep(backoff + Duration::from_millis(jitter_ms));
            backoff = (backoff * 2).min(Duration::from_millis(500));
        }
    }
}

fn no_active_run(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }
    )
}
