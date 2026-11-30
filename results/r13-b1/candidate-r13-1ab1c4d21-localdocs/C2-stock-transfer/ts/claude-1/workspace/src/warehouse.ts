// HTTP client for the provided warehouse system. Every mutation carries a caller-chosen reference,
// so a repeated call (retry, or retry after a timeout that already applied) is one operation.
const base = (): string => {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
};

async function call(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(base() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
  if (!response.ok) throw new Error(`warehouse ${path} -> ${response.status} ${json.error ?? text}`);
  return json;
}

export interface TransferData {
  readonly transferId: string;
  readonly source: string;
  readonly destination: string;
  readonly product: string;
  readonly quantity: number;
  readonly note?: string;
}

export const refs = {
  dispatch: (id: string) => `${id}:dispatch-note`,
  removal: (id: string) => `${id}:remove-units`,
  arrival: (id: string) => `${id}:arrival-note`,
  addition: (id: string) => `${id}:add-units`,
  reversal: (id: string, original: string) => `${original}:reversal`,
};

export const warehouse = {
  async stock(w: string, product: string, signal?: AbortSignal): Promise<number> {
    const q = new URLSearchParams({ warehouse: w, product });
    return (await call("GET", `/warehouse/stock?${q}`, undefined, signal)).units as number;
  },
  ledgerNote(t: TransferData, type: "dispatch" | "arrival", reference: string, signal?: AbortSignal) {
    return call("POST", "/warehouse/ledger-notes", {
      reference, transfer_id: t.transferId, warehouse: type === "dispatch" ? t.source : t.destination,
      note_type: type, product: t.product, quantity: t.quantity, ...(t.note ? { note: t.note } : {}),
    }, signal);
  },
  removeUnits(t: TransferData, reference: string, signal?: AbortSignal) {
    return call("POST", "/warehouse/stock/removals",
      { reference, transfer_id: t.transferId, warehouse: t.source, product: t.product, quantity: t.quantity }, signal);
  },
  addUnits(t: TransferData, reference: string, signal?: AbortSignal) {
    return call("POST", "/warehouse/stock/additions",
      { reference, transfer_id: t.transferId, warehouse: t.destination, product: t.product, quantity: t.quantity }, signal);
  },
  reverse(t: TransferData, originalReference: string, signal?: AbortSignal) {
    return call("POST", "/warehouse/reversals", {
      reference: refs.reversal(t.transferId, originalReference),
      original_reference: originalReference, transfer_id: t.transferId,
    }, signal);
  },
};
