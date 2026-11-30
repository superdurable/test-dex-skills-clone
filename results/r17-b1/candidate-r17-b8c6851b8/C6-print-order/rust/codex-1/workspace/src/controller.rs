use std::{io, path::Path, time::Duration};

use dex_sdk::{Client, FlowStatus, IdReusePolicy, StartFlowOptions};
use serde::Serialize;

use crate::order::{Order, PackingSummary, PrintOrder};

fn flow_id(order_number: &str) -> String {
    format!("print-order-{order_number}")
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum OrderStatus {
    Rendering,
    Ready { packing_summary: PackingSummary },
    Failed { reason: String },
    Canceled,
    Terminated,
}

#[derive(Serialize)]
struct StatusResponse<'a> {
    order_number: &'a str,
    run_id: String,
    #[serde(flatten)]
    status: OrderStatus,
}

pub fn start(client: &Client, input: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let order: Order = serde_json::from_reader(io::BufReader::new(std::fs::File::open(input)?))?;
    order.validate().map_err(io::Error::other)?;
    let order_number = order.order_number.clone();
    let id = flow_id(&order_number);
    let run_id = client.start_flow_with_options(
        &PrintOrder::default(),
        &id,
        order,
        StartFlowOptions::new().id_reuse_policy(IdReusePolicy::Disallow),
    )?;
    print_json(&serde_json::json!({ "order_number": order_number, "run_id": run_id }))
}

pub fn status(client: &Client, order_number: &str) -> Result<(), Box<dyn std::error::Error>> {
    let id = flow_id(order_number);
    let info = client.describe_flow(&id)?;
    let status = match info.status {
        FlowStatus::Running => OrderStatus::Rendering,
        FlowStatus::Completed => {
            let closed = client.wait_for_flow_with_timeout(&id, Duration::from_secs(10))?;
            OrderStatus::Ready {
                packing_summary: closed.single_output()?,
            }
        }
        FlowStatus::Failed | FlowStatus::ServerSideTimeoutInternalOnly => {
            let closed = client.wait_for_flow_with_timeout(&id, Duration::from_secs(10))?;
            OrderStatus::Failed {
                reason: closed
                    .error_message()
                    .unwrap_or("rendering failed")
                    .to_owned(),
            }
        }
        FlowStatus::Canceled => OrderStatus::Canceled,
        FlowStatus::Terminated => OrderStatus::Terminated,
    };
    print_json(&StatusResponse {
        order_number,
        run_id: info.run_id,
        status,
    })
}

fn print_json(value: &impl Serialize) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write;

    let mut stdout = io::stdout().lock();
    serde_json::to_writer_pretty(&mut stdout, value)?;
    writeln!(stdout)?;
    Ok(())
}
