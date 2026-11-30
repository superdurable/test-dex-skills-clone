use crate::auction::{
    Admission, Auction, Bid, END_AUCTION, INDEX, Index, PAGES, PLACE_BID, STATUS, Status,
};
use dex_sdk::{Client, IdReusePolicy, SdkError, SdkResult, StartFlowOptions};
use std::{thread, time::Duration};

pub struct Controller<'a> {
    pub client: &'a Client,
}
impl Controller<'_> {
    pub fn start(&self, id: &str, request_id: &str) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &Auction::default(),
            id,
            (),
            StartFlowOptions::new()
                .request_id(request_id)
                .id_reuse_policy(IdReusePolicy::Disallow)
                .ignore_already_started(true),
        )
    }
    pub fn bid(&self, id: &str, bid: Bid) -> SdkResult<Admission> {
        loop {
            match self.client.invoke_rpc(id, PLACE_BID, bid.clone()) {
                Err(SdkError::RpcLockConflict { .. }) => thread::sleep(Duration::from_millis(10)),
                result => return result,
            }
        }
    }
    pub fn close(&self, id: &str, note: String) -> SdkResult<Admission> {
        loop {
            match self.client.invoke_rpc(id, END_AUCTION, note.clone()) {
                Err(SdkError::RpcLockConflict { .. }) => thread::sleep(Duration::from_millis(10)),
                result => return result,
            }
        }
    }
    pub fn state(&self, id: &str) -> SdkResult<(Option<Status>, Option<Index>)> {
        self.client.get_attributes(id, (&STATUS, &INDEX))
    }
    // Cursor is the exclusive sequence upper bound. It is stable across new bids.
    pub fn bids(&self, id: &str, before: Option<u64>) -> SdkResult<(Vec<Bid>, Option<u64>)> {
        loop {
            let (_, idx) = self.state(id)?;
            let count = idx.unwrap_or_default().count;
            let end = before.unwrap_or(count).min(count);
            let oldest = count.saturating_sub(2000);
            if end <= oldest {
                return Ok((Vec::new(), None));
            }
            let begin = end.saturating_sub(50).max(oldest);
            let first = begin / 50;
            let last = (end - 1) / 50;
            let key = |n: u64| {
                if n == count / 50 {
                    "current".to_string()
                } else {
                    format!("{n:020}")
                }
            };
            let (snapshot, a, b) = self.client.get_attributes(
                id,
                (
                    &INDEX,
                    &PAGES.instance(key(first)),
                    &PAGES.instance(key(last)),
                ),
            )?;
            if snapshot.unwrap_or_default().count != count {
                continue;
            }
            let a = a.unwrap_or_default();
            let b = b.unwrap_or_default();
            let mut result = Vec::new();
            for seq in (begin..end).rev() {
                let page = if seq / 50 == first { &a } else { &b };
                if let Some(bid) = page.get((seq % 50) as usize) {
                    result.push(bid.clone());
                }
            }
            return Ok((result, (begin > oldest).then_some(begin)));
        }
    }
}
