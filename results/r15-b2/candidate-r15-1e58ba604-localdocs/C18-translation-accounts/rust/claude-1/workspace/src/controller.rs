//! Minimal controller: every user action and every read of state.

use std::sync::Arc;

use dex_sdk::{
    Client, FlowStatus, IdReusePolicy, SdkError, StartFlowOptions, StopFlowOptions,
};
use serde::Serialize;

use crate::account::{CLOSE_ACCOUNT_INTAKE, GET_ACCOUNT_STATUS};
use crate::job::{JOB_DOCUMENT, JOB_FAILURE, JOB_STATE, JOB_VENDOR_ID};
use crate::model::{
    AccountStatus, Delivery, DocumentInfo, account_flow_id, account_for_customer, all_accounts,
    translation_number_for,
};
use crate::submission::{SubmissionFlow, SubmitInput};

pub struct Controller {
    client: Arc<Client>,
}

#[derive(Debug, Serialize)]
pub struct SubmissionReceipt {
    pub submission_number: String,
    pub translation_number: String,
    pub account: String,
}

#[derive(Debug, Serialize)]
pub struct TranslationStatus {
    pub translation_number: String,
    /// queued | translating | translated | failed | stopped | unknown
    pub state: String,
    pub submission_number: Option<String>,
    pub account: Option<String>,
    pub vendor_job_id: Option<String>,
    pub failure: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ActionResult {
    pub outcome: String,
}

fn result(outcome: &str) -> Result<ActionResult, SdkError> {
    Ok(ActionResult { outcome: outcome.to_string() })
}

impl Controller {
    pub fn new(client: Arc<Client>) -> Self {
        Controller { client }
    }

    /// Accepts a document. The returned submission number is only handed out once the
    /// submission is durably recorded in Dex.
    pub fn submit(
        &self,
        customer_id: &str,
        document_name: &str,
        target_language: &str,
    ) -> Result<SubmissionReceipt, SdkError> {
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let submission_number = format!("S-{suffix}");
        let translation_number = translation_number_for(&submission_number);
        let account = account_for_customer(customer_id);
        let document = DocumentInfo {
            submission_number: submission_number.clone(),
            translation_number: translation_number.clone(),
            customer_id: customer_id.to_string(),
            document_name: document_name.to_string(),
            target_language: target_language.to_string(),
            account: account.clone(),
        };
        self.start_submission(&submission_number, document, true)?;
        Ok(SubmissionReceipt { submission_number, translation_number, account })
    }

    fn start_submission(
        &self,
        flow_id: &str,
        document: DocumentInfo,
        ensure_job: bool,
    ) -> Result<(), SdkError> {
        let input = SubmitInput {
            delivery: Delivery { delivery_id: flow_id.to_string(), document },
            ensure_job,
            round: 0,
            delay_secs: 0,
        };
        let options = StartFlowOptions::new()
            .request_id(flow_id)
            .ignore_already_started(true)
            .id_reuse_policy(IdReusePolicy::Disallow);
        self.client
            .start_flow_with_options(&SubmissionFlow::default(), flow_id, input, options)
            .map(|_| ())
    }

    /// Looks a translation up by its translation number.
    pub fn translation_status(&self, translation_number: &str) -> Result<TranslationStatus, SdkError> {
        let mut status = TranslationStatus {
            translation_number: translation_number.to_string(),
            state: "unknown".to_string(),
            submission_number: None,
            account: None,
            vendor_job_id: None,
            failure: None,
        };
        let info = match self.client.describe_flow(translation_number) {
            Ok(info) => info,
            Err(SdkError::FlowNotFound { .. }) => {
                // The job is created by the submission; before that it is only queued.
                let submission = format!("S-{}", translation_number.trim_start_matches("T-"));
                if translation_number.starts_with("T-") && self.client.describe_flow(&submission).is_ok() {
                    status.state = "queued".to_string();
                    status.submission_number = Some(submission);
                }
                return Ok(status);
            }
            Err(error) => return Err(error),
        };
        let (document, state, vendor, failure) = self.client.get_attributes(
            translation_number,
            (&*JOB_DOCUMENT, &*JOB_STATE, &*JOB_VENDOR_ID, &*JOB_FAILURE),
        )?;
        if let Some(document) = document {
            status.submission_number = Some(document.submission_number);
            status.account = Some(document.account);
        }
        status.vendor_job_id = vendor;
        status.failure = failure;
        status.state = match info.status {
            FlowStatus::Running => state.unwrap_or_else(|| "queued".to_string()),
            FlowStatus::Completed => "translated".to_string(),
            FlowStatus::Failed | FlowStatus::ServerSideTimeoutInternalOnly => "failed".to_string(),
            FlowStatus::Terminated | FlowStatus::Canceled => "stopped".to_string(),
        };
        Ok(status)
    }

    /// Stops a translation by its translation number.
    pub fn stop_translation(&self, translation_number: &str) -> Result<ActionResult, SdkError> {
        match self.client.stop_flow(translation_number, StopFlowOptions::cancel().reason("stopped by operator")) {
            Ok(()) => result("stopped"),
            Err(SdkError::FlowClosing { .. } | SdkError::FlowNotActiveOrNotFound { .. }) => {
                result("already finished")
            }
            Err(SdkError::FlowNotFound { .. }) => {
                // Not created yet: stop the submission that would create it.
                let submission = format!("S-{}", translation_number.trim_start_matches("T-"));
                match self.client.stop_flow(&submission, StopFlowOptions::cancel()) {
                    Ok(()) => result("stopped before start"),
                    Err(SdkError::FlowNotFound { .. }) => result("not found"),
                    Err(SdkError::FlowClosing { .. } | SdkError::FlowNotActiveOrNotFound { .. }) => {
                        result("already finished")
                    }
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    /// Retries a failed or stopped translation: the document goes through its account again.
    pub fn retry_translation(&self, translation_number: &str) -> Result<ActionResult, SdkError> {
        let info = match self.client.describe_flow(translation_number) {
            Ok(info) => info,
            Err(SdkError::FlowNotFound { .. }) => return result("not found"),
            Err(error) => return Err(error),
        };
        match info.status {
            FlowStatus::Running => return result("still in progress"),
            FlowStatus::Completed => return result("already translated"),
            _ => {}
        }
        let (document,) = self.client.get_attributes(translation_number, (&*JOB_DOCUMENT,))?;
        let Some(document) = document else { return result("not found") };
        let delivery_id = format!("{translation_number}-retry-{}", info.run_id);
        self.start_submission(&delivery_id, document, true)?;
        result("retry submitted")
    }

    /// Closes the current intake of an account.
    pub fn close_account(&self, account: &str) -> Result<ActionResult, SdkError> {
        match self.client.invoke_rpc_without_input(&account_flow_id(account), CLOSE_ACCOUNT_INTAKE) {
            Ok(()) => result("closing"),
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                result("already shut down")
            }
            Err(error) => Err(error),
        }
    }

    /// Waiting and running documents of one account.
    pub fn account_status(&self, account: &str) -> Result<AccountStatus, SdkError> {
        let idle = AccountStatus {
            account: account.to_string(),
            waiting: 0,
            running: 0,
            intake_closed: false,
            state: "idle".to_string(),
        };
        let flow_id = account_flow_id(account);
        match self.client.describe_flow(&flow_id) {
            Ok(info) if info.status == FlowStatus::Running => {}
            Ok(_) | Err(SdkError::FlowNotFound { .. }) => return Ok(idle),
            Err(error) => return Err(error),
        }
        match self.client.invoke_rpc_without_input(&flow_id, GET_ACCOUNT_STATUS) {
            Ok(mut status) => {
                status.account = account.to_string();
                if status.intake_closed {
                    status.state = "closing".to_string();
                }
                Ok(status)
            }
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => Ok(idle),
            Err(error) => Err(error),
        }
    }

    pub fn all_account_statuses(&self) -> Result<Vec<AccountStatus>, SdkError> {
        all_accounts().iter().map(|account| self.account_status(account)).collect()
    }
}
