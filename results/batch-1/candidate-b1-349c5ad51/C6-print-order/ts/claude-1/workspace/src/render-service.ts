// Fixed-result stand-in for the external render service. No real calls are made.
import type { PhotoToRender } from "./order-flow.js";

export interface RenderOutcome {
  readonly renderId: string;
  readonly fileRef: string;
}

export interface RenderService {
  /** `idempotencyKey` is stable across retries of one photo. */
  render(photo: PhotoToRender, idempotencyKey: string, signal: AbortSignal): Promise<RenderOutcome>;
}

export class FixedRenderService implements RenderService {
  public async render(photo: PhotoToRender, idempotencyKey: string): Promise<RenderOutcome> {
    return { renderId: `render:${idempotencyKey}`, fileRef: `renders/${photo.photoId}-${photo.printSize}-${photo.paperType}.tif` };
  }
}
