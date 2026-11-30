use std::error::Error;

use dex_sdk::{Client, FlowStatus, IdReusePolicy, StartFlowOptions};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::print_order::{ORDER_STATE, OrderRequest, OrderState, PrintOrder};

#[derive(Serialize)]
pub(crate) struct Submission {
    order_number: String,
    flow_id: String,
    run_id: String,
}

pub(crate) fn submit(client: &Client, order: OrderRequest) -> Result<Submission, Box<dyn Error>> {
    order.validate()?;
    let order_number = order.order_number.clone();
    let flow_id = flow_id(&order_number);
    let request_id = format!("{:x}", Sha256::digest(serde_json::to_vec(&order)?));
    let run_id = client.start_flow_with_options(
        &PrintOrder,
        &flow_id,
        order,
        StartFlowOptions::new()
            .id_reuse_policy(IdReusePolicy::Disallow)
            .request_id(request_id)
            .ignore_already_started(true)
            .initial_attribute(&ORDER_STATE, OrderState::Rendering),
    )?;
    Ok(Submission {
        order_number,
        flow_id,
        run_id,
    })
}

pub(crate) fn status(client: &Client, order_number: &str) -> Result<OrderState, Box<dyn Error>> {
    let flow_id = flow_id(order_number);
    let (state,) = client.get_attributes(&flow_id, (&ORDER_STATE,))?;
    if let Some(state @ (OrderState::Ready { .. } | OrderState::Failed { .. })) = state {
        return Ok(state);
    }

    let info = client.describe_flow(&flow_id)?;
    if info.status == FlowStatus::Running {
        return Ok(OrderState::Rendering);
    }

    // The order may have finished between the attribute read and DescribeFlow.
    let (state,) = client.get_attributes(&flow_id, (&ORDER_STATE,))?;
    match state {
        Some(state @ (OrderState::Ready { .. } | OrderState::Failed { .. })) => Ok(state),
        _ if info.status == FlowStatus::Completed => {
            Err("completed order is missing its packing summary".into())
        }
        _ => Ok(OrderState::Failed {
            error: format!("order ended with Dex status {:?}", info.status),
        }),
    }
}

fn flow_id(order_number: &str) -> String {
    format!("print-order-{:x}", Sha256::digest(order_number.as_bytes()))
}
