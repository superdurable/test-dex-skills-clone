// Thin client for the provided warehouse system (DEX_TEST_SERVICES_URL).
const baseUrl = (): string => {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
};

async function call(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(baseUrl() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  // Any non-200 (503 unavailable, 504 timeout after apply, ...) throws so Dex retries
  // with the same caller-chosen reference; the system treats repeats as one operation.
  if (!response.ok) throw new Error(`warehouse ${method} ${path} -> ${response.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

export interface Transfer {
  readonly transferId: string;
  readonly source: string;
  readonly destination: string;
  readonly product: string;
  readonly quantity: number;
  readonly note?: string;
}

export const getStock = async (warehouse: string, product: string, signal?: AbortSignal): Promise<number> =>
  (await call("GET", `/warehouse/stock?warehouse=${encodeURIComponent(warehouse)}&product=${encodeURIComponent(product)}`, undefined, signal)).units;

export const writeNote = (t: Transfer, noteType: "dispatch" | "arrival", reference: string, signal?: AbortSignal) =>
  call("POST", "/warehouse/ledger-notes", {
    reference, transfer_id: t.transferId, note_type: noteType, product: t.product, quantity: t.quantity,
    warehouse: noteType === "dispatch" ? t.source : t.destination,
    ...(t.note ? { note: t.note } : {}),
  }, signal);

export const removeUnits = (t: Transfer, reference: string, signal?: AbortSignal) =>
  call("POST", "/warehouse/stock/removals", { reference, transfer_id: t.transferId, warehouse: t.source, product: t.product, quantity: t.quantity }, signal);

export const addUnits = (t: Transfer, reference: string, signal?: AbortSignal) =>
  call("POST", "/warehouse/stock/additions", { reference, transfer_id: t.transferId, warehouse: t.destination, product: t.product, quantity: t.quantity }, signal);

export const reverse = (t: Transfer, reference: string, originalReference: string, signal?: AbortSignal) =>
  call("POST", "/warehouse/reversals", { reference, original_reference: originalReference, transfer_id: t.transferId }, signal);
