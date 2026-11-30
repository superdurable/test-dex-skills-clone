"""Stand-in for the external render service: a function with a fixed result."""
from dataclasses import dataclass


@dataclass(frozen=True)
class PhotoSpec:
    photo_id: str
    print_size: str
    paper_type: str


def render_photo(photo: PhotoSpec) -> str:
    """Pretend to render one photo and return where the rendered file is."""
    return f"renders/{photo.photo_id}-{photo.print_size}-{photo.paper_type}.png"
