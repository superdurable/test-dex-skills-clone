//! Minimal controller: starts the Flow, triggers every user action, reads state.

use std::time::Duration;

use dex_sdk::{Client, IdReusePolicy, SdkError, SdkResult, StartFlowOptions};

use super::flow::*;

pub fn flow_id_for(prescription_id: &str) -> String {
    format!("rx-reminder-{prescription_id}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EndingOutcome {
    /// This action ended the reminders.
    Ended(String),
    /// Reminders had already ended, for the reason given (it may be the other action).
    AlreadyEnded(String),
}

#[derive(Debug, Clone)]
pub struct ReminderState {
    pub status: Option<String>,
    pub reminders_sent: i64,
    pub reminders_failed: i64,
    pub ended_by: Option<String>,
    pub first_time_unreadable: bool,
    pub first_reminder_note: Option<String>,
}

pub struct ReminderController<'a> {
    pub client: &'a Client,
}

impl ReminderController<'_> {
    /// Starts reminders for a prescription. Safe to repeat: the same
    /// prescription always maps to the same Flow ID and request ID.
    pub fn start_reminders(&self, request: ReminderRequest) -> SdkResult<String> {
        let flow_id = flow_id_for(&request.prescription_id);
        let options = StartFlowOptions::new()
            .request_id(format!("start-{}", request.prescription_id))
            .ignore_already_started(true)
            // A prescription is reminded once; a finished or running run is never replaced.
            .id_reuse_policy(IdReusePolicy::Disallow);
        self.client
            .start_flow_with_options(&PrescriptionReminderFlow::default(), &flow_id, request, options)?;
        Ok(flow_id)
    }

    /// The prescription was refilled.
    pub fn record_refill(&self, prescription_id: &str) -> SdkResult<EndingOutcome> {
        self.end(prescription_id, ENDED_BY_REFILL, RECORD_REFILL)
    }

    /// The patient replied STOP.
    pub fn record_patient_stop(&self, prescription_id: &str) -> SdkResult<EndingOutcome> {
        self.end(prescription_id, ENDED_BY_PATIENT_STOP, RECORD_PATIENT_STOP)
    }

    fn end(
        &self,
        prescription_id: &str,
        mine: &str,
        rpc: dex_sdk::Rpc<(), String>,
    ) -> SdkResult<EndingOutcome> {
        let flow_id = flow_id_for(prescription_id);
        let mut backoff = Duration::from_millis(50);
        for _ in 0..6 {
            match self.client.invoke_rpc_without_input(&flow_id, rpc) {
                Ok(reason) => return Ok(Self::outcome(reason, mine)),
                // The Flow is closing or closed: reconcile from stored state.
                Err(
                    error @ (SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }),
                ) => {
                    return match self.read(&flow_id)? {
                        (_, _, _, Some(reason), _, _) => Ok(Self::outcome(reason, mine)),
                        _ => Err(error),
                    };
                }
                // A reminder is being sent right now; the ending is not yet accepted. Retry.
                Err(SdkError::RpcLockConflict { .. }) => {
                    std::thread::sleep(backoff);
                    backoff *= 2;
                }
                Err(error) => return Err(error),
            }
        }
        self.client.invoke_rpc_without_input(&flow_id, rpc).map(|reason| Self::outcome(reason, mine))
    }

    fn outcome(reason: String, mine: &str) -> EndingOutcome {
        if reason == mine { EndingOutcome::Ended(reason) } else { EndingOutcome::AlreadyEnded(reason) }
    }

    #[allow(clippy::type_complexity)]
    fn read(
        &self,
        flow_id: &str,
    ) -> SdkResult<(Option<String>, Option<i64>, Option<i64>, Option<String>, Option<bool>, Option<String>)> {
        self.client.get_attributes(
            flow_id,
            (&REMINDER_STATUS, &REMINDERS_SENT, &REMINDERS_FAILED, &END_REASON, &FIRST_TIME_UNREADABLE, &FIRST_REMINDER_NOTE),
        )
    }

    /// Reads committed state; works while running and after the Flow closed.
    pub fn get_state(&self, prescription_id: &str) -> SdkResult<ReminderState> {
        let (status, sent, failed, ended_by, unreadable, note) = self.read(&flow_id_for(prescription_id))?;
        Ok(ReminderState {
            status,
            reminders_sent: sent.unwrap_or(0),
            reminders_failed: failed.unwrap_or(0),
            ended_by,
            first_time_unreadable: unreadable.unwrap_or(false),
            first_reminder_note: note,
        })
    }
}
