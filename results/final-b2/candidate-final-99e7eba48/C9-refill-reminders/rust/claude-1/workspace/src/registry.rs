use crate::reminders::flow::PrescriptionReminderFlow;
use dex_sdk::{Registry, SdkResult};

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrescriptionReminderFlow::default())
}
