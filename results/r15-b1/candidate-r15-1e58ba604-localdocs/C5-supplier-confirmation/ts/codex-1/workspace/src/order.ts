import { jsonCodec } from "@superdurable/dex";

export type ActionKind = "confirm" | "decline" | "cancel";

export interface OrderAction {
  readonly kind: ActionKind;
  readonly note?: string;
}

export interface OrderActionBatch {
  readonly receivedAt: number;
  readonly actions: readonly OrderAction[];
}

export type OrderState = { readonly purchase_order_number: string } & (
  | { readonly status: "waiting" }
  | {
      readonly status: "confirmed";
      readonly note: string;
      readonly fulfilment:
        | { readonly status: "pending" }
        | { readonly status: "handed_off"; readonly fulfilment_number: string }
        | { readonly status: "needs_review" };
    }
  | { readonly status: "declined"; readonly note: string }
  | { readonly status: "cancelled"; readonly reason: "buyer" | "deadline"; readonly note?: string }
);

export function isOrderNumber(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value);
}

export function isActionKind(value: unknown): value is ActionKind {
  return value === "confirm" || value === "decline" || value === "cancel";
}

export function isNote(value: unknown): value is string {
  return typeof value === "string" && value.length <= 500 && value.trim().length > 0;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const actionBatchCodec = jsonCodec<OrderActionBatch>({
  typeName: "OrderActionBatch",
  decode(value) {
    if (!isObject(value) || typeof value.receivedAt !== "number" ||
        !Number.isSafeInteger(value.receivedAt) || !Array.isArray(value.actions) ||
        value.actions.length < 1 || value.actions.length > 3) {
      throw new TypeError("Invalid purchase order action batch");
    }
    const actions = value.actions.map((action): OrderAction => {
      if (!isObject(action) || !isActionKind(action.kind)) {
        throw new TypeError("Invalid purchase order action");
      }
      if (action.kind === "cancel" && action.note === undefined) return { kind: action.kind };
      if (!isNote(action.note)) throw new TypeError("Invalid purchase order note");
      return { kind: action.kind, note: action.note.trim() };
    });
    return { receivedAt: value.receivedAt, actions };
  },
});
