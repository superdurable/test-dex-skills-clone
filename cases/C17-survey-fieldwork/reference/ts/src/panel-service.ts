/** A fake panel service that returns fixed response counts. */

import type { FieldworkRequest } from "./survey-models.js";

export class FakePanelService {
  /** Returns the panel's response count; a panel ID ending in "-closed" fails. */
  public async collectResponseCount(request: FieldworkRequest): Promise<number> {
    if (request.panelId.endsWith("-closed")) {
      throw new Error(`panel ${request.panelId} is closed`);
    }
    return 120 + (request.panelId.length % 7) * 10;
  }
}
