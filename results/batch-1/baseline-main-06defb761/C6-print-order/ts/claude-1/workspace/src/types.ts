import { jsonCodec } from "@superdurable/dex";

export interface PhotoSpec {
  readonly photoId: string;
  readonly printSize: string;
  readonly paperType: string;
}

export interface PrintOrder {
  readonly orderId: string;
  readonly photos: readonly PhotoSpec[];
}

export interface PhotoRenderResult {
  readonly photoId: string;
  readonly status: "rendered" | "failed";
  /** Render service output reference when rendered; failure detail when failed. */
  readonly detail: string;
}

export interface PackingSummary {
  readonly orderId: string;
  readonly photoCount: number;
  readonly results: readonly PhotoRenderResult[];
}

export type OrderStatus = "rendering" | "ready" | "failed";

export const MAX_PHOTOS_PER_ORDER = 200;

function isPhoto(value: unknown): value is PhotoSpec {
  const p = value as Partial<PhotoSpec> | null;
  return (
    typeof p === "object" && p !== null &&
    typeof p.photoId === "string" && p.photoId !== "" &&
    typeof p.printSize === "string" && typeof p.paperType === "string"
  );
}

export const printOrderCodec = jsonCodec<PrintOrder>({
  typeName: "PrintOrder",
  decode: (value) => {
    const o = value as Partial<PrintOrder>;
    if (typeof o.orderId !== "string" || !Array.isArray(o.photos) || !o.photos.every(isPhoto)) {
      throw new TypeError("invalid PrintOrder");
    }
    return { orderId: o.orderId, photos: o.photos };
  },
});

export const photoRenderResultCodec = jsonCodec<PhotoRenderResult>({ typeName: "PhotoRenderResult" });
export const packingSummaryCodec = jsonCodec<PackingSummary>({ typeName: "PackingSummary" });
