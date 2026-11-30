import { jsonCodec } from "@superdurable/dex";
import type { AccountInput } from "./vendor-account-flow.js";
import type { TranslationRequest } from "./translation-flow.js";


/** One offer of a translation to an account. A new round starts after each refusal, return, or retry. */
export interface OfferInput {
  readonly request: TranslationRequest;
  readonly round: number;
}

export interface TranslationRef {
  readonly translationId: string;
  readonly round: number;
}

export type AdmissionDecision = { readonly round: number; readonly decision: "start" | "reoffer" };

export type AccountEvent =
  | { readonly kind: "offer"; readonly translationId: string; readonly round: number }
  | { readonly kind: "finished"; readonly translationId: string; readonly round: number }
  | { readonly kind: "close" };


function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new TypeError(`invalid ${name}`);
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new TypeError(`invalid ${name}`);
  return value;
}
function num(value: unknown, name: string): number {
  if (typeof value !== "number") throw new TypeError(`invalid ${name}`);
  return value;
}

export const requestCodecDecode = (value: unknown): TranslationRequest => {
  const v = object(value, "TranslationRequest");
  return {
    customerId: text(v.customerId, "customerId"),
    documentText: text(v.documentText, "documentText"),
    targetLanguage: text(v.targetLanguage, "targetLanguage"),
  };
};

export const translationRequestCodec = jsonCodec<TranslationRequest>({ typeName: "TranslationRequest", decode: requestCodecDecode });
export const offerInputCodec = jsonCodec<OfferInput>({
  typeName: "OfferInput",
  decode: (value) => {
    const v = object(value, "OfferInput");
    return { request: requestCodecDecode(v.request), round: num(v.round, "round") };
  },
});
export const translationRefCodec = jsonCodec<TranslationRef>({
  typeName: "TranslationRef",
  decode: (value) => {
    const v = object(value, "TranslationRef");
    return { translationId: text(v.translationId, "translationId"), round: num(v.round, "round") };
  },
});
export const admissionDecisionCodec = jsonCodec<AdmissionDecision>({
  typeName: "AdmissionDecision",
  decode: (value) => {
    const v = object(value, "AdmissionDecision");
    const decision = text(v.decision, "decision");
    if (decision !== "start" && decision !== "reoffer") throw new TypeError("invalid decision");
    return { round: num(v.round, "round"), decision };
  },
});
export const accountEventCodec = jsonCodec<AccountEvent>({
  typeName: "AccountEvent",
  decode: (value) => {
    const v = object(value, "AccountEvent");
    const kind = text(v.kind, "kind");
    if (kind === "close") return { kind };
    if (kind !== "offer" && kind !== "finished") throw new TypeError("invalid kind");
    return { kind, translationId: text(v.translationId, "translationId"), round: num(v.round, "round") };
  },
});
export const accountInputCodec = jsonCodec<AccountInput>({
  typeName: "AccountInput",
  decode: (value) => ({ accountNumber: num(object(value, "AccountInput").accountNumber, "accountNumber") }),
});
export const refListCodec = jsonCodec<TranslationRef[]>({
  typeName: "TranslationRefList",
  decode: (value) => {
    if (!Array.isArray(value)) throw new TypeError("invalid list");
    return value.map((item) => {
      const v = object(item, "TranslationRef");
      return { translationId: text(v.translationId, "translationId"), round: num(v.round, "round") };
    });
  },
});
