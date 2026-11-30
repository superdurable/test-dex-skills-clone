//! Account admission state for the translation service.
//!
//! This is a partial implementation: see README.md before using it.
use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, RpcResult,
};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

const MAX_WAITING: usize = 500;
const MAX_RUNNING: usize = 25;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AccountState {
    pub closing: bool,
    pub waiting: Vec<String>,
    pub running: Vec<String>,
}

pub static ACCOUNT: LazyLock<Attribute<AccountState>> = LazyLock::new(|| Attribute::new("account"));
pub const OFFER: Rpc<String, bool> = Rpc::new("OfferDocument");
pub const CLAIM: Rpc<String, bool> = Rpc::new("ClaimTranslation");
pub const FINISH: Rpc<String, ()> = Rpc::new("FinishTranslation");
pub const CLOSE: Rpc<(), ()> = Rpc::new("CloseIntake");
pub const STATUS: Rpc<(), AccountState> = Rpc::new("GetAccountStatus");

#[derive(Default)]
pub struct AccountFlow;

impl Flow for AccountFlow {
    type StartInput = ();
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&ACCOUNT)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER.lock(ACCOUNT.lock()), Self::offer)
            .function(CLAIM.lock(ACCOUNT.lock()), Self::claim)
            .procedure(FINISH.lock(ACCOUNT.lock()), Self::finish)
            .procedure_without_input(CLOSE.lock(ACCOUNT.lock()), Self::close)
            .function_without_input(STATUS, Self::status)
    }
}

impl AccountFlow {
    fn offer(&self, ctx: &mut Context, id: String) -> HandlerResult<RpcResult<bool>> {
        let mut s = ACCOUNT.get(ctx)?.unwrap_or_default();
        if s.waiting.contains(&id) || s.running.contains(&id) {
            return Ok(RpcResult::new(true));
        }
        if s.closing && !s.running.is_empty() {
            return Ok(RpcResult::new(false));
        }
        if s.closing {
            s.closing = false;
        }
        if s.waiting.len() >= MAX_WAITING {
            return Ok(RpcResult::new(false));
        }
        s.waiting.push(id);
        ACCOUNT.set(ctx, s)?;
        Ok(RpcResult::new(true))
    }
    fn claim(&self, ctx: &mut Context, id: String) -> HandlerResult<RpcResult<bool>> {
        let mut s = ACCOUNT.get(ctx)?.unwrap_or_default();
        if s.running.contains(&id) {
            return Ok(RpcResult::new(true));
        }
        if s.closing || s.running.len() >= MAX_RUNNING || s.waiting.first() != Some(&id) {
            return Ok(RpcResult::new(false));
        }
        s.waiting.remove(0);
        s.running.push(id);
        ACCOUNT.set(ctx, s)?;
        Ok(RpcResult::new(true))
    }
    fn finish(&self, ctx: &mut Context, id: String) -> HandlerResult<()> {
        let mut s = ACCOUNT.get(ctx)?.unwrap_or_default();
        s.running.retain(|x| x != &id);
        s.waiting.retain(|x| x != &id);
        ACCOUNT.set(ctx, s)
    }
    fn close(&self, ctx: &mut Context) -> HandlerResult<()> {
        let mut s = ACCOUNT.get(ctx)?.unwrap_or_default();
        s.closing = true;
        s.waiting.clear();
        ACCOUNT.set(ctx, s)
    }
    fn status(&self, ctx: &mut Context) -> HandlerResult<RpcResult<AccountState>> {
        Ok(RpcResult::new(ACCOUNT.get(ctx)?.unwrap_or_default()))
    }
}
