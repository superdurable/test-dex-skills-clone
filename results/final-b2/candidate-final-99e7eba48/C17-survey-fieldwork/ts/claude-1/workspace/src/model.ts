// Shared business types. Study and fieldwork are separate top-level Flows.

export type StudyKind = "full" | "quick";

export interface StudyInput {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: StudyKind;
  readonly panels: readonly string[];
}

export interface FieldworkInput {
  readonly fieldworkNumber: string;
  readonly panel: string;
  /** Flow ID of the study that wants the outcome reported. Absent for fieldwork started directly. */
  readonly reportToStudyFlowId?: string;
}

export type FieldworkOutcome =
  | { readonly kind: "responses"; readonly count: number }
  | { readonly kind: "failed"; readonly reason: string };

export interface FieldworkReport {
  readonly fieldworkNumber: string;
  readonly outcome: FieldworkOutcome;
}

/** The study's one record per fieldwork. Outcome and terminal status are kept apart. */
export interface FieldworkRecord {
  readonly fieldworkNumber: string;
  readonly panel: string;
  readonly outcome?: FieldworkOutcome;
  /** Terminal Flow status of the fieldwork, or "notFound". Set by reconciliation. */
  readonly terminalStatus?: string;
  /** True only when the study's own stop request was accepted. */
  readonly stopRequested?: boolean;
}

export interface PanelResult {
  readonly panel: string;
  readonly fieldworkNumber: string;
  readonly responseCount?: number;
  readonly failure?: string;
}

export interface FullStudyReport {
  readonly studyNumber: string;
  readonly kind: "full";
  readonly panels: readonly PanelResult[];
}

export interface QuickStudyReport {
  readonly studyNumber: string;
  readonly kind: "quick";
  readonly endedPanels: readonly PanelResult[];
  readonly stoppedFieldworkNumbers: readonly string[];
}

export type StudyReport = FullStudyReport | QuickStudyReport;

export const MIN_PANELS = 2;
export const MAX_PANELS = 500;
/** Every fieldwork ends by itself after this long. */
export const FIELDWORK_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;

export function studyFlowId(studyNumber: string): string {
  return `study-${studyNumber}`;
}

export function fieldworkNumberFor(studyNumber: string, panelIndex: number): string {
  return `${studyNumber}-FW${panelIndex + 1}`;
}

/** Quick studies close when this many fieldworks have ended (half, rounded up). */
export function endedNeeded(kind: StudyKind, panelCount: number): number {
  return kind === "full" ? panelCount : Math.ceil(panelCount / 2);
}

export function validateStudyInput(input: StudyInput): void {
  if (!input.studyNumber) throw new RangeError("studyNumber is required");
  if (!input.questionnaire) throw new RangeError("questionnaire is required");
  if (input.kind !== "full" && input.kind !== "quick") throw new RangeError("kind must be full or quick");
  if (input.panels.length < MIN_PANELS || input.panels.length > MAX_PANELS) {
    throw new RangeError(`a study needs ${MIN_PANELS} to ${MAX_PANELS} panels`);
  }
  if (input.panels.some((panel) => !panel)) throw new RangeError("panel names must be non-empty");
}
