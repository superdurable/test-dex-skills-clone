use std::time::Duration;

use photo_orders::controller::Controller;
use photo_orders::model::*;

fn photo(id: &str, size: &str, paper: &str) -> Photo {
    Photo { photo_id: id.into(), print_size: size.into(), paper_type: paper.into() }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "localhost:8801".into());
    let ctl = std::sync::Arc::new(Controller::start(&address, std::env::temp_dir().join("photo-orders-cache")).await?);

    // Unique order ID per run; override with ORDER_ID. Add a "fail-*" photo to see a failed render.
    let order_id = std::env::var("ORDER_ID").unwrap_or_else(|_| format!("order-{}", std::process::id()));
    let mut photos = vec![photo("p1", "4x6", "glossy"), photo("p2", "5x7", "matte"), photo("p3", "8x10", "lustre")];
    if std::env::var("WITH_FAILING_PHOTO").is_ok() {
        photos.push(photo("fail-p4", "4x6", "glossy"));
    }
    let order = PrintOrder { order_id: order_id.clone(), photos };

    // Client calls block, so keep them off the async executor.
    let c = ctl.clone();
    let id = order_id.clone();
    let run_id = tokio::task::spawn_blocking(move || c.submit_order(order)).await??;
    println!("started {order_id} (run {run_id})");

    let c = ctl.clone();
    let id2 = id.clone();
    println!("state: {:?}", tokio::task::spawn_blocking(move || c.read_order(&id2)).await??);

    let c = ctl.clone();
    let id3 = id.clone();
    let settled = tokio::task::spawn_blocking(move || c.wait_until_settled(&id3, Duration::from_secs(120))).await??;
    println!("state: {settled:#?}");

    let ctl = std::sync::Arc::try_unwrap(ctl).map_err(|_| "controller still shared")?;
    tokio::task::spawn_blocking(move || ctl.shutdown()).await?;
    Ok(())
}
