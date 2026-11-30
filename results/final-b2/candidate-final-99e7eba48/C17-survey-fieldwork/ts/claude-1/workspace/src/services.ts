// External panel service, replaced by fixed results.

export type FieldworkProgress =
  | { readonly state: "running" }
  | { readonly state: "ended"; readonly responseCount: number };

/** The panel ended the fieldwork without a usable result. Not retryable. */
export class PanelFieldworkFailedError extends Error {}

export interface PanelService {
  checkFieldwork(panel: string, fieldworkNumber: string): Promise<FieldworkProgress>;
}

/**
 * Fixed results: a panel ends at once with 100 + name length responses.
 * Panels named "failing-*" fail; panels named "pending-*" never end on their own,
 * which lets a quick study exercise stopping.
 */
export const fixedPanelService: PanelService = {
  async checkFieldwork(panel) {
    if (panel.startsWith("failing-")) throw new PanelFieldworkFailedError(`panel ${panel} rejected the fieldwork`);
    if (panel.startsWith("pending-")) return { state: "running" };
    return { state: "ended", responseCount: 100 + panel.length };
  },
};
