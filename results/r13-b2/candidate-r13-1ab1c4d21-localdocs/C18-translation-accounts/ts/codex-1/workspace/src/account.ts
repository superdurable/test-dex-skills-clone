import {
  Attribute, booleanCodec, jsonCodec, rpc, StepList, stringCodec,
} from "@superdurable/dex";
import type { Context, Flow, RPCResult } from "@superdurable/dex";

export const RUNNING_LIMIT = 25;
export const WAITING_LIMIT = 500;

export interface AccountState {
  intake: "open" | "draining" | "closed";
  waiting: string[];
  running: string[];
}

export type Admission = "granted" | "queued" | "full" | "draining";
export const accountState = new Attribute("account-state", jsonCodec<AccountState>());
export const emptyAccount: AccountState = { intake: "closed", waiting: [], running: [] };

export function eligible(state: AccountState, position: number): boolean {
  return state.intake === "open" && position < RUNNING_LIMIT - state.running.length;
}

export class VendorAccountFlow implements Flow<void> {
  getFlowType(): string { return "VendorAccountFlow"; }
  getSteps(): StepList<void> { return StepList.empty(); }
  getPersistenceSchema() { return { attributes: [accountState] }; }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [accountState.lock()] })
  offer(context: Context, ticket: string): RPCResult<Admission> {
    const state = accountState.get(context) ?? emptyAccount;
    if (state.running.includes(ticket)) return { output: "granted" };

    const position = state.waiting.indexOf(ticket);
    if (state.intake === "draining") return { output: position < 0 ? "draining" : "queued" };
    if (state.intake === "closed" && position >= 0) return { output: "queued" };

    // A fresh offer opens intake even if the parked queue occupies every waiting place.
    const open: AccountState = { ...state, intake: "open" };
    const queuePosition = position < 0 ? open.waiting.length : position;
    if (eligible(open, queuePosition)) {
      accountState.set(context, {
        ...open,
        waiting: position < 0 ? open.waiting : open.waiting.filter(id => id !== ticket),
        running: [...open.running, ticket],
      });
      return { output: "granted" };
    }
    if (position >= 0) return { output: "queued" };
    if (open.waiting.length >= WAITING_LIMIT) {
      if (state.intake === "closed") accountState.set(context, open);
      return { output: "full" };
    }
    accountState.set(context, { ...open, waiting: [...open.waiting, ticket] });
    return { output: "queued" };
  }

  @rpc({ inputCodec: stringCodec, lockAttributes: [accountState.lock()] })
  release(context: Context, ticket: string): void {
    const state = accountState.get(context) ?? emptyAccount;
    if (!state.running.includes(ticket) && !state.waiting.includes(ticket)) return;
    const running = state.running.filter(id => id !== ticket);
    accountState.set(context, {
      intake: state.intake === "draining" && running.length === 0 ? "closed" : state.intake,
      waiting: state.waiting.filter(id => id !== ticket),
      running,
    });
  }

  @rpc({ outputCodec: booleanCodec, lockAttributes: [accountState.lock()] })
  closeIntake(context: Context): RPCResult<boolean> {
    const state = accountState.get(context) ?? emptyAccount;
    const intake = state.running.length === 0 ? "closed" : "draining";
    if (state.intake !== intake) accountState.set(context, { ...state, intake });
    return { output: intake === "closed" };
  }
}
