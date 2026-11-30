export interface Photo {
  photo_id: string;
  print_size: string;
  paper_type: string;
}

export interface Order {
  order_number: string;
  photos: Photo[];
}

export interface RenderResult {
  photo_id: string;
  rendered_file: string;
}

export interface PackingSummary {
  photo_count: number;
  results: RenderResult[];
}

export type OrderState =
  | { status: "rendering" }
  | { status: "ready"; packing_summary: PackingSummary }
  | { status: "failed"; failed_photo_ids: string[] };

export class InvalidOrder extends Error {}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed()) {
    throw new InvalidOrder(`${field} must be a nonempty, well-formed string`);
  }
  return value;
}

export function parseOrder(value: unknown): Order {
  const order = asRecord(value);
  if (!order || !Array.isArray(order.photos) || order.photos.length < 1 || order.photos.length > 200) {
    throw new InvalidOrder("An order must contain 1 to 200 photos");
  }
  return {
    order_number: requiredString(order.order_number, "order_number"),
    photos: order.photos.map((entry: unknown, index: number) => {
      const photo = asRecord(entry);
      return {
        photo_id: requiredString(photo?.photo_id, `photos[${index}].photo_id`),
        print_size: requiredString(photo?.print_size, `photos[${index}].print_size`),
        paper_type: requiredString(photo?.paper_type, `photos[${index}].paper_type`),
      };
    }),
  };
}
