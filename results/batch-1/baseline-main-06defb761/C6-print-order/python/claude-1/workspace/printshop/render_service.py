"""Stand-in for the external render service: returns a fixed result."""
from dataclasses import dataclass


@dataclass(frozen=True)
class PhotoSpec:
    photo_id: str
    print_size: str
    paper_type: str


def render_photo(photo: PhotoSpec) -> str:
    """Pretend render call. Returns a reference to the rendered file."""
    return f"rendered/{photo.photo_id}_{photo.print_size}_{photo.paper_type}.tif"
