//! A fake render service that returns a fixed result for each photo.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderResult {
    pub photo_id: String,
    pub rendered_file: String,
}

#[derive(Default)]
pub struct FakeRenderService;

impl FakeRenderService {
    pub fn render(&self, order_number: &str, photo: &Photo) -> RenderResult {
        RenderResult {
            photo_id: photo.photo_id.clone(),
            rendered_file: format!(
                "renders/{order_number}/{}-{}-{}.tiff",
                photo.photo_id, photo.print_size, photo.paper_type
            ),
        }
    }
}
