//! Minimal controller for the translation service.
//!
//!   translation_service serve                       run the Worker (keep it running)
//!   translation_service submit <customer> [src] [tgt] [content-ref]
//!   translation_service close <account 0-3>         close an account's current intake
//!   translation_service accounts                    waiting / running per account
//!   translation_service submission <number>         where a submission stands
//!   translation_service translation <number>        translation result
//!   translation_service stop <translation number>   stop a translation
//!
//! `DEX_SERVER_ADDRESS` selects the Dex Server (default 127.0.0.1:8801, the `dexcli dev` address).

use std::sync::Arc;

use translation_service::controller::TranslationController;
use translation_service::runtime::DexRuntime;

fn usage() -> ! {
    eprintln!(
        "usage: translation_service serve | submit <customer> [src] [tgt] [content-ref] | close <0-3> | accounts | submission <number> | translation <number> | stop <translation number>"
    );
    std::process::exit(2)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().cloned().unwrap_or_else(|| usage());
    let command = command.as_str();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let cache_directory = std::env::temp_dir().join(format!("translation-service-cache-{command}-{}", std::process::id()));
    let runtime = DexRuntime::start(&address, cache_directory.clone(), command == "serve").await?;

    if command == "serve" {
        tracing::info!("Worker is running; press Ctrl-C to stop");
        tokio::signal::ctrl_c().await?;
        // The Client owns its own runtime, which must not be dropped on an executor thread.
        tokio::task::spawn_blocking(move || runtime.stop()).await?;
        let _ = std::fs::remove_dir_all(cache_directory);
        return Ok(());
    }

    let controller = Arc::new(TranslationController::new(Arc::clone(&runtime.client)));
    let command = command.to_string();
    let rest: Vec<String> = args[1..].to_vec();
    // Client calls block, so keep them off the async executor thread.
    let result = tokio::task::spawn_blocking(move || {
        let result = run_command(&controller, &command, &rest);
        drop(controller);
        runtime.stop();
        result
    })
    .await?;
    let _ = std::fs::remove_dir_all(cache_directory);
    match result {
        Ok(output) => {
            println!("{output}");
            Ok(())
        }
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(1)
        }
    }
}

fn run_command(controller: &TranslationController, command: &str, rest: &[String]) -> Result<String, String> {
    let arg = |index: usize| rest.get(index).map(String::as_str);
    let failed = |error: dex_sdk::SdkError| format!("{command} failed: {error}");
    let json = |value: &dyn erased::Json| value.render();
    match command {
        "submit" => {
            let customer = arg(0).ok_or("submit needs a customer id")?;
            let ticket = controller
                .submit_document(
                    customer,
                    arg(1).unwrap_or("en"),
                    arg(2).unwrap_or("de"),
                    arg(3).unwrap_or("documents/sample.docx"),
                )
                .map_err(failed)?;
            Ok(json(&ticket))
        }
        "close" => {
            let account: u8 = arg(0).and_then(|value| value.parse().ok()).ok_or("close needs an account 0-3")?;
            if account >= translation_service::model::ACCOUNT_COUNT {
                return Err("account must be 0-3".to_string());
            }
            let result = controller.close_account_intake(account, "operator request").map_err(failed)?;
            Ok(json(&result))
        }
        "accounts" => Ok(json(&controller.all_account_views().map_err(failed)?)),
        "submission" => {
            let status = controller.submission_status(arg(0).ok_or("submission needs a number")?).map_err(failed)?;
            Ok(json(&status))
        }
        "translation" => {
            let status = controller.translation_status(arg(0).ok_or("translation needs a number")?).map_err(failed)?;
            Ok(json(&status))
        }
        "stop" => {
            controller.stop_translation(arg(0).ok_or("stop needs a translation number")?).map_err(failed)?;
            Ok("stopped".to_string())
        }
        _ => usage(),
    }
}

mod erased {
    pub trait Json {
        fn render(&self) -> String;
    }
    impl<T: serde::Serialize> Json for T {
        fn render(&self) -> String {
            serde_json::to_string_pretty(self).unwrap_or_else(|error| format!("unprintable: {error}"))
        }
    }
}
