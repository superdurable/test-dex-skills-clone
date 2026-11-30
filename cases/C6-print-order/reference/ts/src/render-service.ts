/** A fake render service that returns a fixed result for each photo. */

export interface Photo {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}

export interface RenderResult {
  readonly photoId: string;
  readonly renderedFile: string;
}

export class FakeRenderService {
  public render(orderNumber: string, photo: Photo): RenderResult {
    return {
      photoId: photo.photoId,
      renderedFile: `renders/${orderNumber}/${photo.photoId}-${photo.printSize}-${photo.paperType}.tiff`,
    };
  }
}
