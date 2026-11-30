use std::thread;
use std::time::Duration;

use dex_sdk::{
    Client, FlowConfig, FlowResult, FlowStatus, GrpcCode, Rpc, RpcInvokeOptions, SdkError,
    SdkResult, StartFlowOptions, StepDurability, Value,
};
use serde::Serialize;

use crate::auction::{
    Admission, BIDS, Bid, CLOSE_LOT, Ending, LotAuction, PAGE_SIZE, PLACE_BID, PlaceBid,
    RETAINED_BIDS, SELLER_NOTE, TOTAL, bucket_key, bucket_offset,
};

#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum LotStatus {
    Open {
        seller_close_requested: bool,
    },
    Ended {
        ending: Ending,
    },
    Interrupted {
        dex_status: String,
        detail: Option<String>,
    },
}

#[derive(Debug, Serialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next_cursor: Option<u64>,
}

pub struct Controller<'a> {
    client: &'a Client,
}

impl<'a> Controller<'a> {
    pub fn new(client: &'a Client) -> Self {
        Self { client }
    }

    pub fn start(&self, lot_id: &str, request_id: &str) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &LotAuction::default(),
            &flow_id(lot_id),
            (),
            StartFlowOptions::new()
                .config_override(FlowConfig::new().step_durability(StepDurability::Sync))
                .initial_attribute(&TOTAL, 0)
                .request_id(request_id)
                .ignore_already_started(true),
        )
    }

    pub fn bid(&self, lot_id: &str, bid: PlaceBid, request_id: &str) -> SdkResult<Admission> {
        self.submit(lot_id, PLACE_BID, bid, request_id)
    }

    pub fn close(&self, lot_id: &str, note: String, request_id: &str) -> SdkResult<Admission> {
        self.submit(lot_id, CLOSE_LOT, note, request_id)
    }

    fn submit<T: Value + Clone>(
        &self,
        lot_id: &str,
        rpc: Rpc<T, Admission>,
        input: T,
        request_id: &str,
    ) -> SdkResult<Admission> {
        let flow_id = flow_id(lot_id);
        let mut backoff = Duration::from_millis(10);
        loop {
            let result = self.client.invoke_rpc_with_options(
                &flow_id,
                rpc,
                input.clone(),
                RpcInvokeOptions::new().request_id(request_id),
            );
            match result {
                // A full queue rejects the append. Keep waiting for space using the same ID.
                Err(SdkError::Service { service })
                    if service.code() == GrpcCode::ResourceExhausted =>
                {
                    thread::sleep(backoff);
                    backoff = (backoff * 2).min(Duration::from_millis(250));
                }
                Err(SdkError::FlowClosing { .. }) => {
                    return Ok(Admission::refused("lot is ending"));
                }
                Err(SdkError::FlowNotActiveOrNotFound { .. }) => {
                    let info = self.client.describe_flow(&flow_id)?;
                    if info.status == FlowStatus::Running {
                        return result;
                    }
                    return Ok(Admission::refused("lot has ended"));
                }
                _ => return result,
            }
        }
    }

    pub fn status(&self, lot_id: &str) -> SdkResult<LotStatus> {
        let flow_id = flow_id(lot_id);
        let (note,) = self.client.get_attributes(&flow_id, (&*SELLER_NOTE,))?;
        if self.client.describe_flow(&flow_id)?.status == FlowStatus::Running {
            return Ok(LotStatus::Open {
                seller_close_requested: note.is_some(),
            });
        }
        terminal_status(self.client.wait_for_flow(&flow_id)?)
    }

    pub fn wait(&self, lot_id: &str, timeout: Duration) -> SdkResult<LotStatus> {
        terminal_status(
            self.client
                .wait_for_flow_with_timeout(&flow_id(lot_id), timeout)?,
        )
    }

    /// `cursor` is the maximum sequence number to include. Omit it for the newest page.
    pub fn bids(&self, lot_id: &str, cursor: Option<u64>) -> SdkResult<BidPage> {
        let flow_id = flow_id(lot_id);
        let (total,) = self.client.get_attributes(&flow_id, (&*TOTAL,))?;
        let total = total.unwrap_or_default();
        let upper = cursor.unwrap_or(total).min(total);
        if upper == 0 {
            return Ok(BidPage {
                bids: Vec::new(),
                next_cursor: None,
            });
        }

        // The first read fixes the page's upper bound. Fetch both buckets and the
        // current retention boundary from one subsequent, committed snapshot.
        let lower = upper.saturating_sub(PAGE_SIZE - 1).max(1);
        let upper_key = bucket_key(upper);
        let lower_key = bucket_key(lower);
        let upper_instance = BIDS.instance(&upper_key);
        let (current, upper_bids, lower_bids) = if upper_key == lower_key {
            let (current, upper_bids) = self
                .client
                .get_attributes(&flow_id, (&*TOTAL, &upper_instance))?;
            (current, upper_bids, None)
        } else {
            self.client.get_attributes(
                &flow_id,
                (&*TOTAL, &upper_instance, &BIDS.instance(&lower_key)),
            )?
        };

        let oldest = current
            .unwrap_or_default()
            .saturating_sub(RETAINED_BIDS - 1)
            .max(1);
        let bids = (lower.max(oldest)..=upper)
            .rev()
            .map(|sequence| {
                let bucket = if bucket_key(sequence) == upper_key {
                    &upper_bids
                } else {
                    &lower_bids
                };
                bucket
                    .as_ref()
                    .and_then(|bids| bids.get(bucket_offset(sequence)))
                    .filter(|bid| bid.sequence == sequence)
                    .cloned()
                    .ok_or_else(|| SdkError::ValueMapping {
                        message: format!("persisted bid {sequence} missing from its bucket"),
                    })
            })
            .collect::<SdkResult<Vec<_>>>()?;
        Ok(BidPage {
            bids,
            next_cursor: (lower > oldest).then(|| lower - 1),
        })
    }
}

fn terminal_status(result: FlowResult) -> SdkResult<LotStatus> {
    if result.status() == FlowStatus::Completed {
        Ok(LotStatus::Ended {
            ending: result.single_output()?,
        })
    } else {
        Ok(LotStatus::Interrupted {
            dex_status: format!("{:?}", result.status()),
            detail: result.error_message().map(str::to_owned),
        })
    }
}

fn flow_id(lot_id: &str) -> String {
    format!("auction-{lot_id}")
}
