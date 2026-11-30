// Stand-in for the external render service: fixed result, no network.
export interface PhotoSpec {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}

export interface RenderService {
  /** `idempotencyKey` is stable across retries of the same photo. */
  renderPhoto(photo: PhotoSpec, idempotencyKey: string, signal: AbortSignal): Promise<string>;
}

export const fixedRenderService: RenderService = {
  async renderPhoto(photo) {
    return `rendered:${photo.photoId}:${photo.printSize}:${photo.paperType}`;
  },
};
