//! Minimal controller: the service boundary that starts orders and reads their state.

use std::sync::Arc;

use dex_sdk::{Client, SdkResult, StartFlowOptions};

use crate::print_order::{
    OrderStatus, PackingSummary, PrintOrderFlow, PrintOrderRequest, ORDER_STATUS, PACKING_SUMMARY,
};

#[allow(dead_code)] // fields are read through Debug output
/// What shop staff see for one order.
#[derive(Debug)]
pub struct OrderView {
    /// `None` only until the Flow's first Step has run.
    pub status: Option<OrderStatus>,
    /// Present once the order is ready.
    pub packing_summary: Option<PackingSummary>,
}

pub struct OrderController {
    client: Arc<Client>,
}

impl OrderController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    fn flow_id(order_id: &str) -> String {
        format!("print-order-{order_id}")
    }

    /// User action: submit a print order. Safe to repeat for the same order ID.
    pub fn submit_order(&self, request: PrintOrderRequest) -> SdkResult<String> {
        let flow_id = Self::flow_id(&request.order_id);
        let options = StartFlowOptions::new()
            .request_id(format!("submit-{}", request.order_id))
            .ignore_already_started(true);
        self.client
            .start_flow_with_options(&PrintOrderFlow::default(), &flow_id, request, options)?;
        Ok(flow_id)
    }

    /// Staff read: rendering or ready, plus the packing summary once ready.
    pub fn get_order(&self, order_id: &str) -> SdkResult<OrderView> {
        let (status, summary) = self
            .client
            .get_attributes(&Self::flow_id(order_id), (&ORDER_STATUS, &PACKING_SUMMARY))?;
        let packing_summary = if status == Some(OrderStatus::Ready) { summary } else { None };
        Ok(OrderView { status, packing_summary })
    }
}
