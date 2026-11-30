/** Fixed-result stand-ins. A real warehouse must persist and deduplicate reference IDs. */
export interface Transfer { product: string; source: string; destination: string; quantity: number; note?: string }
export type Stage = 'dispatch' | 'remove' | 'arrival' | 'add';
export async function availableStock(_transfer: Transfer, _signal: AbortSignal): Promise<number> { return 100; }
export async function applyOperation(_transfer: Transfer, _stage: Stage, _reference: string, _signal: AbortSignal): Promise<void> { return; }
export async function reverseOperation(_transfer: Transfer, _stage: Stage, _reference: string, _signal: AbortSignal): Promise<void> { return; }
