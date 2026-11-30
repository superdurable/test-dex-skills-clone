import type { RenderService } from "./print-order-flow.js";

/** Fixed-result stand-in for the external render service. */
export const fakeRenderService: RenderService = {
  async renderPhoto(photo) {
    return { outputRef: `rendered/${photo.photoId}-${photo.printSize}-${photo.paperType}.tif` };
  },
};
