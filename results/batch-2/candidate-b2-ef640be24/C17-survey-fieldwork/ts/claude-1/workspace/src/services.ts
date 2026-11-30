// External services replaced by functions that return fixed results.

/** Panel service: runs the survey on one panel and returns the response count. */
export interface PanelService {
  collectResponseCount(panelId: string, fieldworkNumber: string, signal: AbortSignal): Promise<number>;
}

/** Fixed-result stand-in. A panel whose id ends in "-bad" fails; every other panel returns 120. */
export const fixedPanelService: PanelService = {
  async collectResponseCount(panelId: string): Promise<number> {
    if (panelId.endsWith("-bad")) {
      throw new Error(`panel ${panelId} rejected the fieldwork`);
    }
    return 120;
  },
};
