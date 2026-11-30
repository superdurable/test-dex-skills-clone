use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use dex_sdk::{
    BlobCache, Client, ClientOptions, GrpcCode, Registry, RpcInvokeOptions, SdkError, SdkResult,
    StartFlowOptions,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::AppResult;
use crate::flow::{
    END_REASON, END_REMINDERS, EndReason, FilledPrescription, PrescriptionReminders, SCHEDULE,
};

const USAGE: &str = "Usage:
  refill-reminders worker
  refill-reminders start <fill-id> <phone-number> '<YYYY-MM-DD HH:MM IANA-zone>'
  refill-reminders refill <fill-id>
  refill-reminders stop <fill-id>
  refill-reminders status <fill-id>";

pub enum Command {
    Worker,
    Start {
        id: String,
        fill: FilledPrescription,
    },
    End {
        id: String,
        reason: EndReason,
    },
    Status {
        id: String,
    },
}

impl Command {
    pub fn parse(args: impl Iterator<Item = String>) -> AppResult<Self> {
        let args: Vec<_> = args.collect();
        let args: Vec<_> = args.iter().map(String::as_str).collect();
        match args.as_slice() {
            ["worker"] => Ok(Self::Worker),
            ["start", id, phone_number, first_reminder_local]
                if !phone_number.trim().is_empty() =>
            {
                Ok(Self::Start {
                    id: flow_id(id)?,
                    fill: FilledPrescription {
                        phone_number: (*phone_number).into(),
                        first_reminder_local: (*first_reminder_local).into(),
                    },
                })
            }
            [action @ ("refill" | "stop"), id] => Ok(Self::End {
                id: flow_id(id)?,
                reason: if *action == "refill" {
                    EndReason::Refilled
                } else {
                    EndReason::Stop
                },
            }),
            ["status", id] => Ok(Self::Status { id: flow_id(id)? }),
            _ => Err(USAGE.into()),
        }
    }
}

fn flow_id(id: &str) -> AppResult<String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err(
            "Use a fill ID of 1 to 128 letters, numbers, hyphens, underscores or dots".into(),
        );
    }
    Ok(format!("prescription-{id}"))
}

pub fn run(
    command: Command,
    registry: Registry,
    cache: Arc<BlobCache>,
    server: &str,
) -> AppResult<()> {
    let client = Client::try_new(registry, cache, ClientOptions::new().server_address(server))?;
    match command {
        Command::Start { id, fill } => {
            let fingerprint = Sha256::digest(serde_json::to_vec(&fill)?);
            let run_id = client.start_flow_with_options(
                &PrescriptionReminders::new(None),
                &id,
                fill,
                StartFlowOptions::new()
                    .request_id(format!("start-{fingerprint:x}"))
                    .ignore_already_started(true),
            )?;
            print_json(&serde_json::json!({ "flow_id": id, "run_id": run_id }))
        }
        Command::End { id, reason } => {
            let recorded = request_end(&client, &id, reason)?;
            print_json(&serde_json::json!({ "flow_id": id, "ended_by": recorded }))
        }
        Command::Status { id } => {
            let (schedule, ended_by) = client.get_attributes(&id, (&*SCHEDULE, &*END_REASON))?;
            let status = ReminderStatus {
                flow_id: id,
                status: if ended_by.is_some() {
                    "ended"
                } else if schedule.is_some() {
                    "active"
                } else {
                    "initializing"
                },
                ended_by,
                chosen_time_unreadable: schedule.as_ref().map(|s| s.chosen_time_unreadable),
                reminders_sent: schedule.as_ref().map_or(0, |s| s.reminders_sent),
                next_reminder_at: schedule
                    .as_ref()
                    .filter(|_| ended_by.is_none())
                    .map(|s| s.next_reminder_at),
                delivery_confirmation_pending: schedule
                    .is_some_and(|s| s.delivery_confirmation_pending),
            };
            print_json(&status)
        }
        Command::Worker => unreachable!("worker uses a separate entry point"),
    }
}

#[derive(Serialize)]
struct ReminderStatus {
    flow_id: String,
    status: &'static str,
    ended_by: Option<EndReason>,
    chosen_time_unreadable: Option<bool>,
    reminders_sent: u64,
    next_reminder_at: Option<DateTime<Utc>>,
    delivery_confirmation_pending: bool,
}

fn request_end(client: &Client, id: &str, reason: EndReason) -> SdkResult<EndReason> {
    let request_id = match reason {
        EndReason::Refilled => "refill",
        EndReason::Stop => "stop",
    };
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut delay = Duration::from_millis(25);
    loop {
        let result = client.invoke_rpc_with_options(
            id,
            END_REMINDERS,
            reason,
            RpcInvokeOptions::new().request_id(request_id),
        );
        if !result.as_ref().is_err_and(retryable_end_error) || Instant::now() >= deadline {
            return result;
        }
        thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_millis(250));
    }
}

fn retryable_end_error(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::RpcLockConflict { .. } | SdkError::RequestTimeout { .. }
    ) || error
        .service_error()
        .is_some_and(|service| service.code() == GrpcCode::Unavailable)
}

fn print_json(value: &impl Serialize) -> AppResult<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}
