use std::{thread, time::Duration};

use dex_sdk::{
    Client, IdReusePolicy, Rpc, RpcInvokeOptions, SdkError, SdkResult, StartFlowOptions, Value,
};

use crate::flow::{
    AuctionFlow, BIDS, BidInput, BidPage, BidResult, END_AUCTION, EndResult, IDLE_WINDOW_MS,
    LIST_BIDS, LOT, LotState, PAGE_SIZE, PLACE_BID, PageQuery, now_ms,
};

const THIRTY_DAYS: Duration = Duration::from_secs(30 * 24 * 60 * 60);

pub struct Controller<'a> {
    client: &'a Client,
}

impl<'a> Controller<'a> {
    pub fn new(client: &'a Client) -> Self {
        Self { client }
    }

    pub fn start(&self, lot_id: &str, request_id: &str) -> SdkResult<String> {
        self.start_with_idle_window(lot_id, request_id, THIRTY_DAYS)
    }

    pub(crate) fn start_with_idle_window(
        &self,
        lot_id: &str,
        request_id: &str,
        idle_window: Duration,
    ) -> SdkResult<String> {
        let started_at_ms = now_ms();
        let idle_window_ms =
            idle_window
                .as_millis()
                .try_into()
                .map_err(|_| SdkError::InvalidArgument {
                    message: "inactivity window is too large".into(),
                })?;
        let initial = LotState {
            started_at_ms,
            idle_deadline_ms: started_at_ms + idle_window_ms,
            total_accepted_bids: 0,
            ending: None,
        };
        self.client.start_flow_with_options(
            &AuctionFlow::default(),
            lot_id,
            (),
            StartFlowOptions::new()
                .id_reuse_policy(IdReusePolicy::Disallow)
                .request_id(request_id)
                .initial_attribute(&LOT, initial)
                .initial_attribute(&IDLE_WINDOW_MS, idle_window_ms),
        )
    }

    pub fn bid(&self, lot_id: &str, request_id: &str, input: BidInput) -> SdkResult<BidResult> {
        if let Err(reason) = input.validate() {
            return Ok(BidResult::Invalid { reason });
        }
        self.mutate(lot_id, PLACE_BID, request_id, input, |ending| {
            BidResult::Ended { ending }
        })
    }

    pub fn end(&self, lot_id: &str, request_id: &str, note: String) -> SdkResult<EndResult> {
        self.mutate(lot_id, END_AUCTION, request_id, note, |ending| {
            EndResult::AlreadyEnded { ending }
        })
    }

    fn mutate<Input: Value + Clone, Output: Value>(
        &self,
        lot_id: &str,
        rpc: Rpc<Input, Output>,
        request_id: &str,
        input: Input,
        if_ended: impl FnOnce(crate::flow::Ending) -> Output,
    ) -> SdkResult<Output> {
        let options = RpcInvokeOptions::new().request_id(request_id);
        let mut backoff_ms = 2;
        loop {
            match self
                .client
                .invoke_rpc_with_options(lot_id, rpc, input.clone(), options.clone())
            {
                Err(SdkError::RpcLockConflict { .. }) => {
                    let delay = rand::random_range(1..=backoff_ms);
                    thread::sleep(Duration::from_millis(delay));
                    backoff_ms = (backoff_ms * 2).min(100);
                }
                Err(
                    error @ (SdkError::FlowClosing { .. }
                    | SdkError::FlowNotActiveOrNotFound { .. }),
                ) => {
                    let (lot,) = self.client.get_attributes(lot_id, (&LOT,))?;
                    return match lot.and_then(|lot| lot.ending) {
                        Some(ending) => Ok(if_ended(ending)),
                        None => Err(error),
                    };
                }
                result => return result,
            }
        }
    }

    pub fn status(&self, lot_id: &str) -> SdkResult<LotState> {
        let (lot,) = self.client.get_attributes(lot_id, (&LOT,))?;
        lot.ok_or_else(|| SdkError::InvalidArgument {
            message: format!("{lot_id:?} has no auction state"),
        })
    }

    pub fn bids(&self, lot_id: &str, before: Option<u64>) -> SdkResult<BidPage> {
        let before = match before {
            Some(cursor) => cursor,
            None => self.status(lot_id)?.total_accepted_bids + 1,
        };
        let oldest = before.saturating_sub(PAGE_SIZE).max(1);
        let options = (oldest..before).fold(RpcInvokeOptions::new(), |options, sequence| {
            options.load_attribute_map_instance(BIDS.load(sequence.to_string()))
        });
        self.client
            .invoke_rpc_with_options(lot_id, LIST_BIDS, PageQuery { before }, options)
    }
}
