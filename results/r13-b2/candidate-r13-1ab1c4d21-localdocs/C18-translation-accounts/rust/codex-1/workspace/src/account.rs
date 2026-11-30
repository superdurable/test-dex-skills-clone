use std::{collections::VecDeque, sync::LazyLock};

use dex_sdk::{
    Attribute, Client, Context, Flow, HandlerResult, PersistenceSchema, Rpc, RpcList, RpcResult,
    SdkError, SdkResult, StartFlowOptions, Step, StepDecision, StepList, StepOptions,
};
use serde::{Deserialize, Serialize};

pub const ACCOUNTS: [&str; 4] = ["account-1", "account-2", "account-3", "account-4"];
const MAX_RUNNING: usize = 25;
const MAX_WAITING: usize = 500;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Ticket {
    pub translation_number: String,
    pub attempt: u64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Intake {
    #[default]
    Open,
    Draining,
    Closed,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Ledger {
    intake: Intake,
    waiting: VecDeque<Ticket>,
    running: Vec<Ticket>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStatus {
    pub account: String,
    pub intake: Intake,
    pub waiting: usize,
    pub running: usize,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Admission {
    Waiting,
    Granted,
    Full,
    Draining,
    Paused,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Offer {
    pub ticket: Ticket,
    // Once the translation knows it was queued, a poll can only claim its existing entry.
    pub join: bool,
}

static LEDGER: LazyLock<Attribute<Ledger>> = LazyLock::new(|| Attribute::new("account-ledger"));
#[derive(Clone, Debug, Deserialize, Serialize)]
struct Snapshot {
    status: AccountStatus,
    head: Option<Ticket>,
    running: Vec<Ticket>,
}

static SNAPSHOT: LazyLock<Attribute<Snapshot>> =
    LazyLock::new(|| Attribute::new("account-snapshot"));

pub const OFFER: Rpc<Offer, Admission> = Rpc::new("OfferDocument");
pub const RELEASE: Rpc<Ticket, ()> = Rpc::new("ReleaseDocument");
pub const CLOSE: Rpc<(), AccountStatus> = Rpc::new("CloseIntake");

#[derive(Default)]
pub struct VendorAccountFlow {
    establish: EstablishAccount,
}

impl Flow for VendorAccountFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.establish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LEDGER)
            .attribute(&SNAPSHOT)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(OFFER.lock(LEDGER.lock()), Self::offer)
            .procedure(RELEASE.lock(LEDGER.lock()), Self::release)
            .function_without_input(CLOSE.lock(LEDGER.lock()), Self::close)
    }
}

impl Ledger {
    fn status(&self, account: &str) -> AccountStatus {
        AccountStatus {
            account: account.to_owned(),
            intake: self.intake,
            waiting: self.waiting.len(),
            running: self.running.len(),
        }
    }

    fn snapshot(&self, account: &str) -> Snapshot {
        Snapshot {
            status: self.status(account),
            head: self.waiting.front().cloned(),
            running: self.running.clone(),
        }
    }

    fn persist(self, context: &mut Context) -> HandlerResult<AccountStatus> {
        let snapshot = self.snapshot(context.flow_id());
        let status = snapshot.status.clone();
        SNAPSHOT.set(context, snapshot)?;
        LEDGER.set(context, self)?;
        Ok(status)
    }

    fn finish_draining(&mut self) {
        if self.intake == Intake::Draining && self.running.is_empty() {
            self.intake = Intake::Closed;
        }
    }
}

impl VendorAccountFlow {
    fn offer(&self, context: &mut Context, offer: Offer) -> HandlerResult<RpcResult<Admission>> {
        let mut ledger = LEDGER.get_required(context)?;
        let ticket = offer.ticket;
        if ledger.running.contains(&ticket) {
            return Ok(RpcResult::new(Admission::Granted));
        }

        let already_waiting = ledger.waiting.contains(&ticket);
        if ledger.intake == Intake::Draining {
            let reply = if already_waiting {
                Admission::Paused
            } else {
                Admission::Draining
            };
            return Ok(RpcResult::new(reply));
        }
        if ledger.intake == Intake::Closed {
            if already_waiting || !offer.join {
                return Ok(RpcResult::new(Admission::Paused));
            }
            ledger.intake = Intake::Open;
            // Even a full account can resume dispatching its existing backlog.
            if ledger.waiting.len() == MAX_WAITING {
                ledger.persist(context)?;
                return Ok(RpcResult::new(Admission::Full));
            }
        }

        let at_front = ledger.waiting.front() == Some(&ticket);
        if ledger.running.len() < MAX_RUNNING
            && (at_front || (offer.join && ledger.waiting.is_empty()))
        {
            if at_front {
                ledger.waiting.pop_front();
            }
            ledger.running.push(ticket);
            ledger.persist(context)?;
            return Ok(RpcResult::new(Admission::Granted));
        }
        if already_waiting {
            return Ok(RpcResult::new(Admission::Waiting));
        }
        if !offer.join || ledger.waiting.len() == MAX_WAITING {
            return Ok(RpcResult::new(Admission::Full));
        }

        ledger.waiting.push_back(ticket);
        ledger.persist(context)?;
        Ok(RpcResult::new(Admission::Waiting))
    }

    fn release(&self, context: &mut Context, ticket: Ticket) -> HandlerResult<()> {
        let mut ledger = LEDGER.get_required(context)?;
        let before = ledger.running.len() + ledger.waiting.len();
        ledger.running.retain(|entry| entry != &ticket);
        ledger.waiting.retain(|entry| entry != &ticket);
        if ledger.running.len() + ledger.waiting.len() != before {
            ledger.finish_draining();
            ledger.persist(context)?;
        }
        Ok(())
    }

    fn close(&self, context: &mut Context) -> HandlerResult<RpcResult<AccountStatus>> {
        let mut ledger = LEDGER.get_required(context)?;
        ledger.intake = Intake::Draining;
        ledger.finish_draining();
        Ok(RpcResult::new(ledger.persist(context)?))
    }
}

// dex:group group-id:account group-label:"Vendor account"
// dex:explanation text:"Keeps the account record available for intake and close commands."
#[derive(Default)]
struct EstablishAccount;

impl Step for EstablishAccount {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new().on_execute_failure_proceed_to(&EstablishAccount)
    }

    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::dead_end())
    }
}

pub fn for_customer(customer_id: &str) -> &'static str {
    // FNV-1a over UTF-8 bytes is stable across process restarts and Rust versions.
    let hash = customer_id
        .bytes()
        .fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        });
    ACCOUNTS[(hash % ACCOUNTS.len() as u64) as usize]
}

pub fn ensure(client: &Client, account: &str) -> SdkResult<()> {
    let ledger = Ledger::default();
    let options = StartFlowOptions::new()
        .request_id(format!("initialize-{account}"))
        .ignore_already_started(true)
        .initial_attribute(&SNAPSHOT, ledger.snapshot(account))
        .initial_attribute(&LEDGER, ledger);
    client.start_flow_with_options(&VendorAccountFlow::default(), account, (), options)?;
    Ok(())
}

pub fn status(client: &Client, account: &str) -> SdkResult<AccountStatus> {
    match client.get_attributes(account, (&*SNAPSHOT,)) {
        Ok((Some(snapshot),)) => Ok(snapshot.status),
        Ok((None,)) | Err(SdkError::FlowNotFound { .. }) => Ok(Ledger::default().status(account)),
        Err(error) => Err(error),
    }
}

// A queued job needs a locked RPC only when it is eligible to claim the next slot.
pub fn queued_admission(
    client: &Client,
    account: &str,
    ticket: &Ticket,
) -> SdkResult<Option<Admission>> {
    let (snapshot,) = client.get_attributes(account, (&*SNAPSHOT,))?;
    Ok(snapshot.and_then(|snapshot| {
        if snapshot.running.contains(ticket) {
            // A grant can have committed before a Worker lost the RPC response.
            Some(Admission::Granted)
        } else if snapshot.status.intake != Intake::Open {
            Some(Admission::Paused)
        } else if snapshot.status.running == MAX_RUNNING || snapshot.head.as_ref() != Some(ticket) {
            Some(Admission::Waiting)
        } else {
            None
        }
    }))
}
