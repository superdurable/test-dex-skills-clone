/** Replace these fixed-result functions with a warehouse adapter. All mutation
 * references must be durably deduplicated by that system, across restarts. */
export type Operation = 'dispatch' | 'remove' | 'arrival' | 'add';
export interface Transfer { source: string; destination: string; product: string; quantity: number; note?: string }
export class Warehouse {
  async available(_t: Transfer, _signal: AbortSignal): Promise<number> { return 100; }
  async apply(_t: Transfer, _operation: Operation, _reference: string, _signal: AbortSignal): Promise<void> { }
  async reverse(_t: Transfer, _operation: Operation, _reference: string, _signal: AbortSignal): Promise<void> { }
}
