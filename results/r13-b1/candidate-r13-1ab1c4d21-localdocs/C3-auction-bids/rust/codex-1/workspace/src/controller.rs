use std::thread;
use std::time::{Duration, Instant};

use dex_sdk::{
    Client, GrpcCode, IdReusePolicy, Registry, Rpc, RpcInvokeOptions, SdkError, SdkResult,
    StartFlowOptions, Value,
};
use uuid::Uuid;

use crate::flow::{
    Auction, BIDS, END_AUCTION, IDLE_WINDOW, LotState, PAGE_SIZE, PLACE_BID, READ_BIDS, STATE,
};
use crate::{AuctionStatus, BidInput, BidPage, BidResult, CloseResult};

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(Auction::default())
}

pub struct Controller {
    client: Client,
}

impl Controller {
    pub fn new(client: Client) -> Self {
        Self { client }
    }

    pub fn start(&self, lot: &str) -> SdkResult<String> {
        self.start_with_idle_window(lot, IDLE_WINDOW)
    }

    pub(crate) fn start_with_idle_window(&self, lot: &str, window: Duration) -> SdkResult<String> {
        let options = StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::Disallow)
            .request_id("auction-start")
            .ignore_already_started(true)
            .timeout(Duration::ZERO)
            .initial_attribute(&STATE, LotState::open(window));
        self.client
            .start_flow_with_options(&Auction::default(), lot, (), options)
    }

    pub fn bid(&self, lot: &str, input: BidInput, request_id: Uuid) -> SdkResult<BidResult> {
        if let Some(reason) = input.invalid_reason() {
            return Ok(BidResult::Invalid {
                reason: reason.into(),
            });
        }
        match self.mutate(lot, PLACE_BID, input, request_id) {
            Err(error) if inactive(&error) => match self.status(lot)? {
                AuctionStatus::Ended { ending, .. } => Ok(BidResult::Ended { ending }),
                AuctionStatus::Open { .. } => Err(error),
            },
            result => result,
        }
    }

    pub fn end(&self, lot: &str, note: String, request_id: Uuid) -> SdkResult<CloseResult> {
        match self.mutate(lot, END_AUCTION, note, request_id) {
            Err(error) if inactive(&error) => match self.status(lot)? {
                AuctionStatus::Ended { ending, .. } => Ok(CloseResult::AlreadyEnded { ending }),
                AuctionStatus::Open { .. } => Err(error),
            },
            result => result,
        }
    }

    pub fn status(&self, lot: &str) -> SdkResult<AuctionStatus> {
        Ok(self.state(lot)?.status())
    }

    pub fn bids(&self, lot: &str, before: Option<u64>) -> SdkResult<BidPage> {
        let total = self.state(lot)?.accepted_bids;
        let upper = before.map_or(total, |cursor| total.min(cursor.saturating_sub(1)));
        let lower = upper.saturating_sub(PAGE_SIZE - 1).max(1);
        let options = (lower..=upper).fold(RpcInvokeOptions::new(), |options, sequence| {
            options.load_attribute_map_instance(BIDS.load(sequence.to_string()))
        });
        self.client
            .invoke_rpc_with_options(lot, READ_BIDS, upper, options)
    }

    fn state(&self, lot: &str) -> SdkResult<LotState> {
        let (state,) = self.client.get_attributes(lot, (&STATE,))?;
        state.ok_or_else(|| SdkError::InvalidArgument {
            message: format!("Flow {lot:?} has no auction state"),
        })
    }

    fn mutate<I: Value + Clone, O: Value>(
        &self,
        lot: &str,
        rpc: Rpc<I, O>,
        input: I,
        request_id: Uuid,
    ) -> SdkResult<O> {
        let started = Instant::now();
        let options = RpcInvokeOptions::new().request_id(request_id.to_string());
        let mut backoff_ms = 2;
        loop {
            match self
                .client
                .invoke_rpc_with_options(lot, rpc, input.clone(), options.clone())
            {
                Err(SdkError::RpcLockConflict { .. }) => {}
                Err(error)
                    if started.elapsed() < Duration::from_secs(30)
                        && error.service_error().is_some_and(|service| {
                            matches!(
                                service.code(),
                                GrpcCode::Unavailable | GrpcCode::DeadlineExceeded
                            )
                        }) => {}
                result => return result,
            }

            let jitter = u64::from(Uuid::new_v4().as_bytes()[0]) % backoff_ms;
            thread::sleep(Duration::from_millis(backoff_ms + jitter));
            backoff_ms = (backoff_ms * 2).min(100);
        }
    }
}

fn inactive(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }
    )
}
