//! A minimal controller: start a print order, read whether it is ready, and read its packing summary.

use std::sync::Arc;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, Registry, SdkError, SdkResult,
};

use crate::flow::{PackingSummary, PrintOrder, PrintOrderFlow};

pub fn print_order_flow_id(order_number: &str) -> String {
    format!("print-order-{order_number}")
}

pub struct PrintOrderController {
    client: Client,
    flow: PrintOrderFlow,
}

impl PrintOrderController {
    pub fn new(client: Client, flow: PrintOrderFlow) -> Self {
        Self { client, flow }
    }

    /// Starts one run per order number; a repeated start starts nothing new.
    pub fn start_print_order(&self, order: PrintOrder) -> SdkResult<String> {
        let flow_id = print_order_flow_id(&order.order_number);
        match self.client.start_flow(&self.flow, &flow_id, order) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(flow_id),
            Err(error) => Err(error),
        }
    }

    /// Returns "rendering" while the run is open, "ready" once it completed.
    pub fn read_order_status(&self, order_number: &str) -> SdkResult<String> {
        let run = self.client.describe_flow(&print_order_flow_id(order_number))?;
        Ok(match run.status {
            FlowStatus::Running => "rendering".to_string(),
            FlowStatus::Completed => "ready".to_string(),
            other => format!("{other:?}").to_lowercase(),
        })
    }

    /// Waits for the order to be ready and returns its packing summary.
    pub fn read_packing_summary(&self, order_number: &str) -> SdkResult<PackingSummary> {
        self.client
            .wait_for_flow(&print_order_flow_id(order_number))?
            .single_output()
    }
}

pub fn new_print_order_controller(
    server_address: &str,
) -> Result<PrintOrderController, Box<dyn std::error::Error>> {
    let registry = Registry::new().register(PrintOrderFlow::new())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/print-orders",
        1 << 28,
        0,
    )?)?);
    let client = Client::new(
        registry,
        cache,
        ClientOptions::new().server_address(server_address),
    );
    Ok(PrintOrderController::new(client, PrintOrderFlow::new()))
}
