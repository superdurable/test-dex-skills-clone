use crate::{
    AuctionFlow, Bid, BidResponse, CHUNKS, END_AUCTION, LEDGER, OUTCOME, Outcome, PLACE_BID,
};
use dex_sdk::{Client, SdkResult, StartFlowOptions};

pub struct AuctionController<'a> {
    pub client: &'a Client,
}
impl AuctionController<'_> {
    pub fn start(&self, id: &str, request_id: &str) -> SdkResult<String> {
        self.client.start_flow_with_options(
            &AuctionFlow::default(),
            id,
            None,
            StartFlowOptions::new()
                .request_id(request_id)
                .ignore_already_started(true),
        )
    }
    pub fn bid(&self, id: &str, bid: Bid) -> SdkResult<BidResponse> {
        self.client.invoke_rpc(id, PLACE_BID, bid)
    }
    pub fn close(&self, id: &str, note: String) -> SdkResult<()> {
        self.client.invoke_rpc(id, END_AUCTION, note)
    }
    pub fn outcome(&self, id: &str) -> SdkResult<Option<Outcome>> {
        let (outcome,) = self.client.get_attributes(id, (&*OUTCOME,))?;
        Ok(outcome)
    }
    /// `before` is the exclusive sequence cursor returned by a previous call.
    pub fn bids(&self, id: &str, before: Option<u64>) -> SdkResult<(Vec<Bid>, Option<u64>)> {
        let (ledger,) = self.client.get_attributes(id, (&*LEDGER,))?;
        let ledger = ledger.unwrap_or_default();
        let end = before.unwrap_or(ledger.next).min(ledger.next);
        let oldest = ledger.next.saturating_sub(2000);
        let start = end.saturating_sub(50).max(oldest).min(end);
        let mut bids = Vec::new();
        for seq in (start..end).rev() {
            let current_start = ledger.next - ledger.current.len() as u64;
            if seq >= current_start {
                bids.push(ledger.current[(seq - current_start) as usize].clone());
            } else {
                let (chunk,) = self
                    .client
                    .get_attributes(id, (&CHUNKS.instance((seq / 50).to_string()),))?;
                if let Some(chunk) = chunk {
                    if let Some(bid) = chunk.get((seq % 50) as usize) {
                        bids.push(bid.clone());
                    }
                }
            }
        }
        Ok((bids, (start > oldest).then_some(start)))
    }
}
