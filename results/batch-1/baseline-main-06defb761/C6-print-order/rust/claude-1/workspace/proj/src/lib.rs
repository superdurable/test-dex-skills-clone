pub mod controller;
pub mod flow;
pub mod model;
pub mod render_service;

use dex_sdk::{Registry, SdkResult};

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(flow::PrintOrderFlow::default())
}
