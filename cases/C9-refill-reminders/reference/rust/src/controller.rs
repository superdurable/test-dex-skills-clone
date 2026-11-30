//! A minimal controller: start reminders, record a refill or STOP, and read what pharmacists see.

use std::sync::Arc;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry, Rpc, SdkError,
    SdkResult, StartFlowOptions,
};

use crate::flow::{
    RefillReminderFlow, ReminderTurn, ENDED_BY, OPT_OUT_OF_REMINDERS, RECORD_REFILL,
    REMINDERS_SENT, UNREADABLE_REMINDER_TIME,
};

pub fn refill_flow_id(prescription_id: &str) -> String {
    format!("refill-{prescription_id}")
}

#[derive(Clone, Debug)]
pub struct FilledPrescription {
    pub prescription_id: String,
    pub patient_phone: String,
    /// Local time and zone as the partner pharmacy entered it, such as "2026-12-01 09:00 Europe/Berlin".
    pub first_reminder_at: String,
}

#[derive(Clone, Debug)]
pub struct ReminderStatus {
    pub reminders_sent: u64,
    pub ended_by: Option<String>,
    pub unreadable_time: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PatientActionResult {
    Recorded,
    RemindersAlreadyEnded,
}

pub struct RefillReminderController {
    client: Client,
    flow: RefillReminderFlow,
}

impl RefillReminderController {
    pub fn new(client: Client, flow: RefillReminderFlow) -> Self {
        Self { client, flow }
    }

    /// Starts one run per prescription; a repeated start attaches to the same run.
    pub fn start_reminders(&self, prescription: &FilledPrescription) -> SdkResult<String> {
        let flow_id = refill_flow_id(&prescription.prescription_id);
        self.client.start_flow_with_options(
            &self.flow,
            &flow_id,
            ReminderTurn {
                patient_phone: prescription.patient_phone.clone(),
                first_reminder_at: Some(prescription.first_reminder_at.clone()),
                reminder_number: None,
            },
            StartFlowOptions::new()
                .request_id(format!("start-{flow_id}"))
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow),
        )?;
        Ok(flow_id)
    }

    pub fn record_refill(&self, prescription_id: &str) -> SdkResult<PatientActionResult> {
        self.invoke_patient_action(prescription_id, RECORD_REFILL)
    }

    /// The patient replied STOP.
    pub fn opt_out_of_reminders(&self, prescription_id: &str) -> SdkResult<PatientActionResult> {
        self.invoke_patient_action(prescription_id, OPT_OUT_OF_REMINDERS)
    }

    pub fn read_reminder_status(&self, prescription_id: &str) -> SdkResult<ReminderStatus> {
        let (sent, ended_by, unreadable) = self.client.get_attributes(
            &refill_flow_id(prescription_id),
            (&*REMINDERS_SENT, &*ENDED_BY, &*UNREADABLE_REMINDER_TIME),
        )?;
        Ok(ReminderStatus {
            reminders_sent: sent.unwrap_or(0),
            ended_by,
            unreadable_time: unreadable.unwrap_or(false),
        })
    }

    /// A refill or STOP after the reminders ended changes nothing; report it instead of failing.
    fn invoke_patient_action(
        &self,
        prescription_id: &str,
        action: Rpc<(), ()>,
    ) -> SdkResult<PatientActionResult> {
        match self
            .client
            .invoke_rpc_without_input(&refill_flow_id(prescription_id), action)
        {
            Ok(()) => Ok(PatientActionResult::Recorded),
            Err(SdkError::FlowNotActiveOrNotFound { .. }) => {
                Ok(PatientActionResult::RemindersAlreadyEnded)
            }
            Err(error) => Err(error),
        }
    }
}

pub fn new_refill_reminder_controller(
    server_address: &str,
) -> Result<RefillReminderController, Box<dyn std::error::Error>> {
    let registry = Registry::new().register(RefillReminderFlow::default())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/refill-reminders",
        1 << 28,
        0,
    )?)?);
    let client = Client::new(
        registry,
        cache,
        ClientOptions::new().server_address(server_address),
    );
    Ok(RefillReminderController::new(client, RefillReminderFlow::default()))
}

/// Walks through every user action: a readable and an unreadable time, a refill, and a STOP.
pub fn run_refill_reminder_demo(controller: &RefillReminderController) -> SdkResult<()> {
    controller.start_reminders(&FilledPrescription {
        prescription_id: "rx-1001".to_string(),
        patient_phone: "+4915100000001".to_string(),
        first_reminder_at: "2026-12-01 09:00 Europe/Berlin".to_string(),
    })?;
    controller.start_reminders(&FilledPrescription {
        prescription_id: "rx-1002".to_string(),
        patient_phone: "+4915100000002".to_string(),
        first_reminder_at: "next tuesday morning".to_string(),
    })?;
    controller.record_refill("rx-1001")?;
    controller.opt_out_of_reminders("rx-1002")?;
    for prescription_id in ["rx-1001", "rx-1002"] {
        println!("{prescription_id} {:?}", controller.read_reminder_status(prescription_id)?);
    }
    Ok(())
}
