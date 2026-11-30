export type SupplierResponse = {
  action: "confirm" | "decline";
  note: string;
};

export type OrderAction = SupplierResponse | { action: "cancel" };

export type Outcome =
  | { status: "confirmed" | "declined"; note: string }
  | { status: "cancelled"; reason: "buyer" | "deadline" };

export interface OrderState {
  purchase_order_number: string;
  status: "waiting" | Outcome["status"];
  note?: string;
  reason?: "buyer" | "deadline";
  fulfilment_number?: string;
}

export function orderState(number: string, outcome?: Outcome, receipt?: string): OrderState {
  return {
    purchase_order_number: number,
    ...(outcome ?? { status: "waiting" }),
    ...(receipt ? { fulfilment_number: receipt } : {}),
  };
}
