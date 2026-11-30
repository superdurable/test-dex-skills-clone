export type Kind = "ocr" | "color";

export interface ServiceSpec {
  readonly path: string;
}

export const SERVICE_PATHS: Readonly<Record<Kind, string>> = {
  ocr: "/ocr/boxes",
  color: "/color-correction/boxes",
};

/** Calls one box on one service. The reference makes a repeat harmless at the service. */
export async function processBox(
  baseUrl: string,
  kind: Kind,
  reference: string,
  collectionId: string,
  boxNumber: number,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(baseUrl + SERVICE_PATHS[kind], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reference, collection_id: collectionId, box_number: boxNumber }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${kind} service answered ${response.status}: ${text.slice(0, 200)}`);
  }
  return JSON.parse(text);
}
