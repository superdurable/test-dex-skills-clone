//! Minimal controller: starts the process, triggers each user action, reads state.
//! Blocking, like the Client; call from a plain thread or `spawn_blocking`.
use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use dex_sdk::{Client, SdkError, SdkResult, StartFlowOptions};

use crate::reminders::flow::{
    EndReason, PrescriptionReminderFlow, ReminderRequest, ReminderState, END_REASON, END_REMINDERS,
    REMINDER_STATE,
};

pub fn flow_id(prescription_id: &str) -> String {
    format!("prescription-reminders-{prescription_id}")
}

/// What a pharmacist sees.
#[derive(Debug, Clone)]
pub struct ReminderView {
    /// None until the Flow's first Step has written it.
    pub state: Option<ReminderState>,
    /// Some once reminders ended for good, saying which action ended them.
    pub ended_by: Option<EndReason>,
}

pub struct ReminderController {
    client: Arc<Client>,
}

impl ReminderController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Called when a prescription is filled. Safe to repeat: the Flow ID and
    /// request ID come from the prescription, so a repeat returns the same run.
    pub fn start_reminders(&self, request: ReminderRequest) -> SdkResult<String> {
        let id = flow_id(&request.prescription_id);
        let options = StartFlowOptions::new()
            .request_id(format!("start-{}", request.prescription_id))
            .ignore_already_started(true);
        self.client.start_flow_with_options(&PrescriptionReminderFlow::default(), &id, request, options)
    }

    /// The patient refilled the prescription.
    pub fn report_refill(&self, prescription_id: &str) -> SdkResult<EndReason> {
        self.end(prescription_id, EndReason::Refilled)
    }

    /// The patient replied STOP.
    pub fn report_stop_reply(&self, prescription_id: &str) -> SdkResult<EndReason> {
        self.end(prescription_id, EndReason::PatientRepliedStop)
    }

    /// Returns the reason that ended the reminders: the one just accepted, or
    /// the earlier one if reminders had already ended.
    fn end(&self, prescription_id: &str, reason: EndReason) -> SdkResult<EndReason> {
        let id = flow_id(prescription_id);
        let mut delay = Duration::from_millis(200);
        for _ in 0..8 {
            match self.client.invoke_rpc(&id, END_REMINDERS, reason) {
                Ok(effective) => return Ok(effective),
                // A reminder is being sent right now. Retrying is safe: the RPC is idempotent.
                Err(SdkError::RpcLockConflict { .. }) => {
                    sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(5));
                }
                // The Flow closed: reminders already ended. Report which action did it.
                Err(error @ (SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. })) => {
                    let (_, ended) = self.client.get_attributes(&id, (&REMINDER_STATE, &END_REASON))?;
                    if let Some(existing) = ended {
                        return Ok(existing);
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            }
        }
        self.client.invoke_rpc(&id, END_REMINDERS, reason)
    }

    /// Committed state, including after reminders ended.
    pub fn get_state(&self, prescription_id: &str) -> SdkResult<ReminderView> {
        let (state, ended_by) =
            self.client.get_attributes(&flow_id(prescription_id), (&REMINDER_STATE, &END_REASON))?;
        Ok(ReminderView { state, ended_by })
    }
}
