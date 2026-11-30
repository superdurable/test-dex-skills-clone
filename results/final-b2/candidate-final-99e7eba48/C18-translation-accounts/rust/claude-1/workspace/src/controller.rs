//! The service boundary: every user action and every read goes through here.
//! Client calls block, so an async caller runs them with `spawn_blocking`.

use std::sync::Arc;

use dex_sdk::{
    Client, FlowStatus, IdReusePolicy, SdkError, SdkResult, StartFlowOptions, StopFlowOptions,
};
use serde::Serialize;

use crate::account::{
    CloseOutcome, Intake, IntakeState, CLOSE_ACCOUNT_INTAKE, INTAKE, RUNNING_TRANSLATIONS,
};
use crate::model::{
    account_flow_id, submission_flow_id, translation_flow_id, Document, ACCOUNT_COUNT,
};
use crate::submission::{SubmissionFlow, SubmissionRequest, SubmissionStatus, SUBMISSION_STATUS};
use crate::translation::{TranslationRecord, TRANSLATION};

/// What the customer receives at once.
#[derive(Clone, Debug, Serialize)]
pub struct SubmissionTicket {
    pub submission_number: String,
    /// The number operators use to look up, retry or stop the translation.
    pub translation_number: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum AccountState {
    Open,
    /// Intake closed; running translations finish, then the account shuts down.
    Closing,
    /// Not running. A document sent to it opens it again.
    Closed,
}

#[derive(Clone, Debug, Serialize)]
pub struct AccountView {
    pub account: u8,
    pub state: AccountState,
    pub waiting: i64,
    pub running: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum CloseIntakeResult {
    Closing,
    AlreadyClosed,
}

pub struct TranslationController {
    client: Arc<Client>,
}

impl TranslationController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Accepts a document. The submission Flow is the durable record: once this returns, the
    /// document is offered to its account until the account takes it.
    pub fn submit_document(
        &self,
        customer_id: &str,
        source_language: &str,
        target_language: &str,
        content_ref: &str,
    ) -> SdkResult<SubmissionTicket> {
        let submission_number = uuid::Uuid::new_v4().to_string();
        let document = Document {
            id: submission_number.clone(),
            customer_id: customer_id.to_string(),
            source_language: source_language.to_string(),
            target_language: target_language.to_string(),
            content_ref: content_ref.to_string(),
        };
        let flow_id = submission_flow_id(&submission_number);
        let options = StartFlowOptions::new()
            .request_id(format!("submit:{submission_number}"))
            .ignore_already_started(true)
            .id_reuse_policy(IdReusePolicy::Disallow);
        self.client.start_flow_with_options(
            &SubmissionFlow::default(),
            &flow_id,
            SubmissionRequest { document },
            options,
        )?;
        Ok(SubmissionTicket {
            translation_number: translation_flow_id(&submission_number),
            submission_number,
        })
    }

    /// Closes the account's current intake (for example before a vendor contract change).
    pub fn close_account_intake(&self, account: u8, reason: &str) -> SdkResult<CloseIntakeResult> {
        match self.client.invoke_rpc(&account_flow_id(account), CLOSE_ACCOUNT_INTAKE, reason.to_string()) {
            Ok(CloseOutcome::Closing) => Ok(CloseIntakeResult::Closing),
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                Ok(CloseIntakeResult::AlreadyClosed)
            }
            Err(error) => Err(error),
        }
    }

    /// Waiting and running counts of one account.
    pub fn account_view(&self, account: u8) -> SdkResult<AccountView> {
        let flow_id = account_flow_id(account);
        let closed = AccountView { account, state: AccountState::Closed, waiting: 0, running: 0 };
        let running = match self.client.describe_flow(&flow_id) {
            Ok(info) => info.status == FlowStatus::Running,
            Err(SdkError::FlowNotFound { .. }) => return Ok(closed),
            Err(error) => return Err(error),
        };
        if !running {
            return Ok(closed);
        }
        let (intake, translations) =
            self.client.get_attributes(&flow_id, (&INTAKE, &RUNNING_TRANSLATIONS))?;
        let intake: Intake = intake.unwrap_or_default();
        Ok(AccountView {
            account,
            state: match intake.state {
                IntakeState::Open => AccountState::Open,
                IntakeState::Closing => AccountState::Closing,
            },
            waiting: intake.waiting,
            running: translations.map_or(0, |list| list.len()),
        })
    }

    pub fn all_account_views(&self) -> SdkResult<Vec<AccountView>> {
        (0..ACCOUNT_COUNT).map(|account| self.account_view(account)).collect()
    }

    pub fn submission_status(&self, submission_number: &str) -> SdkResult<Option<SubmissionStatus>> {
        let (status,) = self
            .client
            .get_attributes(&submission_flow_id(submission_number), (&SUBMISSION_STATUS,))?;
        Ok(status)
    }

    /// `None` while the document still waits and its translation has not started.
    pub fn translation_status(&self, submission_number: &str) -> SdkResult<Option<TranslationRecord>> {
        match self
            .client
            .get_attributes(&translation_flow_id(submission_number), (&TRANSLATION,))
        {
            Ok((record,)) => Ok(record),
            Err(SdkError::FlowNotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Operator action on one translation, by its translation number.
    pub fn stop_translation(&self, translation_number: &str) -> SdkResult<()> {
        self.client.stop_flow(translation_number, StopFlowOptions::cancel())
    }
}
