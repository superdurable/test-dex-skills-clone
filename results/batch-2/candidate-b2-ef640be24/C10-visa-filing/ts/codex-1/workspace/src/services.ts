// Replace these fixed-result functions with idempotent portal and notification adapters.
export async function submit(_application: unknown, reference: string, _signal: AbortSignal): Promise<string> { return `case-${reference}`; }
export async function lookup(_caseNumber: string, _signal: AbortSignal): Promise<'received' | 'in review' | 'approved' | 'refused'> { return 'approved'; }
// Reference-based withdrawal also covers a submit whose result was lost at the deadline.
export async function withdraw(_reference: string, _signal: AbortSignal): Promise<void> {}
export async function notifyStaff(_reference: string, _reason: string, _signal: AbortSignal): Promise<void> {}
export async function notifyTraveler(_reference: string, _signal: AbortSignal): Promise<void> {}
