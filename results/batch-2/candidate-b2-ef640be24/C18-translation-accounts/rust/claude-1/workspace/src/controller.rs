//! The boundary of the service: every user action and every read goes through here.

use std::sync::Arc;

use dex_sdk::{Client, FlowStatus, SdkError, SdkResult, StartFlowOptions};

use crate::account::{ACCOUNT_STATE, CLOSE_ACCOUNT_INTAKE};
use crate::deps::Deps;
use crate::model::{
    account_flow_id, all_account_ids, submission_flow_id, translation_flow_id, AccountState,
    Document, SubmissionRequest, SubmissionStatus,
};
use crate::submission::{SubmissionFlow, SUBMISSION_STATUS};
use crate::translation::{TRANSLATED_TEXT, TRANSLATION_STATUS};
use crate::vendor::FixedVendor;

#[derive(Clone, Debug)]
pub struct AccountOverview {
    pub account_id: String,
    /// False while the account is shut down; it opens again with the next document.
    pub open: bool,
    pub closing: bool,
    pub waiting: usize,
    pub running: usize,
}

#[derive(Debug, Eq, PartialEq)]
pub enum CloseOutcome {
    CloseRequested,
    /// The account was not open, so there was nothing to close.
    AlreadyShutDown,
}

pub struct TranslationController {
    client: Arc<Client>,
}

impl TranslationController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Accepts a document and returns its submission number at once. Everything after this
    /// (offering to the account, offering again after a refusal) is the Flow's job.
    pub fn submit_document(&self, customer_id: &str, document: Document) -> SdkResult<String> {
        let submission_no = uuid::Uuid::new_v4().simple().to_string();
        let request = SubmissionRequest {
            submission_no: submission_no.clone(),
            customer_id: customer_id.to_string(),
            document,
        };
        self.client.start_flow_with_options(
            &SubmissionFlow::new(Deps::detached(Arc::new(FixedVendor))),
            &submission_flow_id(&submission_no),
            request,
            StartFlowOptions::new()
                .request_id(submission_no.clone())
                .ignore_already_started(true),
        )?;
        Ok(submission_no)
    }

    /// Closes the current intake of an account: nothing new starts, running translations
    /// finish, then the account shuts down.
    pub fn close_account_intake(&self, account_id: &str) -> SdkResult<CloseOutcome> {
        match self
            .client
            .invoke_rpc(&account_flow_id(account_id), CLOSE_ACCOUNT_INTAKE, ())
        {
            Ok(()) => Ok(CloseOutcome::CloseRequested),
            Err(
                SdkError::FlowNotActiveOrNotFound { .. }
                | SdkError::FlowNotFound { .. }
                | SdkError::FlowClosing { .. },
            ) => Ok(CloseOutcome::AlreadyShutDown),
            Err(error) => Err(error),
        }
    }

    pub fn account_overview(&self, account_id: &str) -> SdkResult<AccountOverview> {
        let flow_id = account_flow_id(account_id);
        let shut_down = AccountOverview {
            account_id: account_id.to_string(),
            open: false,
            closing: false,
            waiting: 0,
            running: 0,
        };
        match self.client.describe_flow(&flow_id) {
            Ok(info) if info.status == FlowStatus::Running => {}
            Ok(_) | Err(SdkError::FlowNotFound { .. }) => return Ok(shut_down),
            Err(error) => return Err(error),
        }
        match self.client.get_attributes(&flow_id, (&ACCOUNT_STATE,)) {
            Ok((state,)) => {
                let state: AccountState = state.unwrap_or_default();
                Ok(AccountOverview {
                    account_id: account_id.to_string(),
                    open: true,
                    closing: state.closing,
                    waiting: state.waiting.len(),
                    running: state.running.len(),
                })
            }
            Err(SdkError::FlowNotFound { .. }) => Ok(shut_down),
            Err(error) => Err(error),
        }
    }

    pub fn all_account_overviews(&self) -> SdkResult<Vec<AccountOverview>> {
        all_account_ids().iter().map(|id| self.account_overview(id)).collect()
    }

    pub fn submission_status(&self, submission_no: &str) -> SdkResult<Option<SubmissionStatus>> {
        match self
            .client
            .get_attributes(&submission_flow_id(submission_no), (&SUBMISSION_STATUS,))
        {
            Ok((status,)) => Ok(status),
            Err(SdkError::FlowNotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Status and translated text of one translation job, by translation number.
    pub fn translation_status(
        &self,
        translation_no: &str,
    ) -> SdkResult<Option<(Option<String>, Option<String>)>> {
        match self.client.get_attributes(
            &translation_flow_id(translation_no),
            (&TRANSLATION_STATUS, &TRANSLATED_TEXT),
        ) {
            Ok((status, text)) => Ok(Some((status, text))),
            Err(SdkError::FlowNotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }
}
