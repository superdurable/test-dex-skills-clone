//! Runs against a real Dex Server: start one with `dexcli dev` (default 127.0.0.1:8801).
use std::time::{Duration, Instant};

use dex_sdk::{StepExecutionId, TimerId};
use prescription_reminders::controller::{flow_id, ReminderController, ReminderView};
use prescription_reminders::reminders::flow::{
    EndReason, FirstReminderTime, ReminderRequest, SendReminder,
};
use prescription_reminders::runtime::DexRuntime;

fn request(id: &str, first: &str) -> ReminderRequest {
    ReminderRequest {
        prescription_id: id.into(),
        patient_phone: "+49 30 0000000".into(),
        message: "Time to refill.".into(),
        first_reminder_at: first.into(),
    }
}

fn wait_until(controller: &ReminderController, id: &str, check: impl Fn(&ReminderView) -> bool) -> ReminderView {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(view) = controller.get_state(id) {
            if check(&view) {
                return view;
            }
        }
        assert!(Instant::now() < deadline, "condition not reached for {id}");
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn unique(prefix: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{prefix}-{nanos}")
}

#[test]
fn reminders_end_by_first_action_and_unreadable_time_sends_now() {
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = tempfile::tempdir().unwrap();
    let runtime = DexRuntime::start(&address, cache.path().to_path_buf()).expect("start");
    let controller = ReminderController::new(runtime.client.clone());

    // Unreadable time: first reminder right away, pharmacist sees why.
    let bad = unique("bad");
    let run = controller.start_reminders(request(&bad, "next tuesday-ish")).unwrap();
    assert_eq!(run, controller.start_reminders(request(&bad, "next tuesday-ish")).unwrap(), "repeat start");
    let view = wait_until(&controller, &bad, |v| v.state.as_ref().is_some_and(|s| s.reminders_sent == 1));
    let state = view.state.unwrap();
    assert!(matches!(state.first_reminder_time, FirstReminderTime::Unreadable { .. }));
    assert_eq!(state.last_reference.as_deref(), Some(format!("{}-reminder-1", flow_id(&bad)).as_str()));

    // Refill ends it; a later STOP does not change who ended it.
    assert_eq!(controller.report_refill(&bad).unwrap(), EndReason::Refilled);
    assert_eq!(controller.report_stop_reply(&bad).unwrap(), EndReason::Refilled);
    let view = wait_until(&controller, &bad, |v| v.ended_by.is_some());
    assert_eq!(view.ended_by, Some(EndReason::Refilled));
    assert_eq!(view.state.unwrap().reminders_sent, 1, "nothing sent after the end");

    // Readable future time: nothing is sent until the Timer fires.
    let good = unique("good");
    controller.start_reminders(request(&good, "2099-12-01 09:00 Europe/Berlin")).unwrap();
    let view = wait_until(&controller, &good, |v| v.state.is_some());
    assert_eq!(view.state.as_ref().unwrap().reminders_sent, 0);
    assert!(matches!(view.state.unwrap().first_reminder_time, FirstReminderTime::Chosen { .. }));
    runtime
        .client
        .skip_timer(&flow_id(&good), StepExecutionId::of(&SendReminder), TimerId::by_condition_id("next-reminder"))
        .unwrap();
    wait_until(&controller, &good, |v| v.state.as_ref().is_some_and(|s| s.reminders_sent == 1));
    assert_eq!(controller.report_stop_reply(&good).unwrap(), EndReason::PatientRepliedStop);
    let view = wait_until(&controller, &good, |v| v.ended_by.is_some());
    assert_eq!(view.ended_by, Some(EndReason::PatientRepliedStop));
    assert_eq!(view.state.unwrap().reminders_sent, 1);
}
