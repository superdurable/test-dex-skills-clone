//! Controller CLI.
//!
//!   translation_service serve                          run the Worker (blocks)
//!   translation_service submit <customer> <document> <language>
//!   translation_service status <translation-number>
//!   translation_service retry  <translation-number>
//!   translation_service stop   <translation-number>
//!   translation_service close-account <account-N>
//!   translation_service accounts                       waiting/running per account
//!   translation_service account <account-N>

use serde::Serialize;
use translation_service::controller::Controller;
use translation_service::runtime::Runtime;

fn print<T: Serialize, E: std::fmt::Display>(value: Result<T, E>) -> i32 {
    match value {
        Ok(value) => {
            println!("{}", serde_json::to_string_pretty(&value).unwrap_or_default());
            0
        }
        Err(error) => {
            eprintln!("error: {error}");
            1
        }
    }
}

fn usage() -> i32 {
    eprintln!("usage: translation_service serve | submit <customer> <document> <language> | status|retry|stop <translation-number> | close-account <account> | accounts | account <account>");
    2
}

fn main() {
    tracing_subscriber::fmt().with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first().map(String::as_str) else {
        std::process::exit(usage());
    };
    let serving = command == "serve";
    let mut runtime = match Runtime::start(serving) {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("startup failed: {error}");
            std::process::exit(1);
        }
    };
    let controller = Controller::new(runtime.client.clone());
    let arg = |index: usize| args.get(index).cloned();
    let code = match (command, arg(1), arg(2), arg(3)) {
        ("serve", ..) => {
            eprintln!("Worker registered; serving");
            runtime.wait_for_worker();
            0
        }
        ("submit", Some(customer), Some(document), Some(language)) => {
            print(controller.submit(&customer, &document, &language))
        }
        ("status", Some(number), ..) => print(controller.translation_status(&number)),
        ("retry", Some(number), ..) => print(controller.retry_translation(&number)),
        ("stop", Some(number), ..) => print(controller.stop_translation(&number)),
        ("close-account", Some(account), ..) => print(controller.close_account(&account)),
        ("accounts", ..) => print(controller.all_account_statuses()),
        ("account", Some(account), ..) => print(controller.account_status(&account)),
        _ => usage(),
    };
    runtime.stop();
    std::process::exit(code);
}
