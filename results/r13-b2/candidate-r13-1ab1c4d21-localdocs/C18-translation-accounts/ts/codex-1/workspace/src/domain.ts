import { createHash } from "node:crypto";

export const accounts = ["account-1", "account-2", "account-3", "account-4"] as const;
export type Account = typeof accounts[number];

export interface DocumentRequest {
  customer_id: string;
  document_name: string;
  target_language: string;
}

export interface Document extends DocumentRequest {
  account: Account;
  submission_number: string;
  translation_number: string;
}

export function accountFor(customerId: string): Account {
  const firstByte = createHash("sha256").update(customerId).digest().readUInt8();
  return accounts[firstByte % accounts.length]!;
}

export function documentRequest(value: unknown): DocumentRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a JSON object");
  }
  const data = value as Record<string, unknown>;
  return {
    customer_id: requiredString(data.customer_id, "customer_id"),
    document_name: requiredString(data.document_name, "document_name"),
    target_language: requiredString(data.target_language, "target_language"),
  };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) {
    throw new TypeError(field + " must be a nonempty string of at most 4096 characters");
  }
  return value;
}
