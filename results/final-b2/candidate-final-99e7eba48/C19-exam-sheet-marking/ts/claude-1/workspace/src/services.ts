import type { ScoringService } from "./types.js";

/** Stand-in for the external scoring service: a fixed result for every sheet. */
export const fixedScoringService: ScoringService = {
  async scoreSheet(_sheetId: string, _signal: AbortSignal) {
    return { score: 75 };
  },
};
