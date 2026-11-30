//! Real Dex Server test (start one with `dexcli dev`, default 127.0.0.1:8801, ideally fresh).
//! It runs its own Worker and fills one account past its limits.

use std::time::{Duration, Instant};

use translation_service::controller::{AccountState, TranslationController};
use translation_service::model::{account_for_customer, MAX_RUNNING_PER_ACCOUNT, MAX_WAITING_PER_ACCOUNT};
use translation_service::runtime::DexRuntime;
use translation_service::submission::SubmissionState;

fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if condition() {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn account_runs_25_keeps_500_waiting_refuses_the_rest_and_closes() {
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let directory = std::env::temp_dir().join(format!("account-limits-{}", std::process::id()));
    let runtime = DexRuntime::start(&address, directory.clone(), true).await.expect("start Dex runtime");
    let client = runtime.client.clone();

    tokio::task::spawn_blocking(move || {
        let controller = TranslationController::new(client);
        let customer = format!("limits-customer-{}", std::process::id());
        let account = account_for_customer(&customer);
        let total = MAX_RUNNING_PER_ACCOUNT + MAX_WAITING_PER_ACCOUNT as usize + 5;
        let tickets: Vec<_> = (0..total)
            .map(|index| {
                controller
                    .submit_document(&customer, "en", "de", &format!("pending:doc-{index}"))
                    .expect("submission accepted at once")
            })
            .collect();

        wait_until("25 running and 500 waiting", || {
            let view = controller.account_view(account).expect("read account");
            view.running == MAX_RUNNING_PER_ACCOUNT && view.waiting == MAX_WAITING_PER_ACCOUNT
        });
        // The five documents beyond the limits are refused, not lost: still offered.
        wait_until("five refused submissions", || {
            let offering = tickets
                .iter()
                .filter(|ticket| {
                    controller
                        .submission_status(&ticket.submission_number)
                        .ok()
                        .flatten()
                        .is_some_and(|status| status.state == SubmissionState::Offering && status.last_refusal.is_some())
                })
                .count();
            offering == 5
        });

        controller.close_account_intake(account, "test").expect("close intake");
        wait_until("closing with nothing waiting", || {
            let view = controller.account_view(account).expect("read account");
            view.state == AccountState::Closing && view.waiting == 0 && view.running == MAX_RUNNING_PER_ACCOUNT
        });
    })
    .await
    .expect("test body");
    tokio::task::spawn_blocking(move || runtime.stop()).await.expect("stop");
    let _ = std::fs::remove_dir_all(directory);
}
