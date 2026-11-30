import type { SmsSender } from "./flow.js";

export function createSmsSender(baseUrl: string): SmsSender {
  return {
    async send({ reference, phoneNumber, text, tag, signal }) {
      try {
        const res = await fetch(`${baseUrl}/sms/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reference, phone_number: phoneNumber, text, tag }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        const body = (await res.json().catch(() => ({}))) as { message_id?: string; error?: string };
        if (res.ok && body.message_id) return { ok: true, messageId: body.message_id };
        const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        return { ok: false, permanent, detail: `sms ${res.status}: ${body.error ?? ""}` };
      } catch (e) {
        return { ok: false, permanent: false, detail: `sms call failed: ${String(e)}` };
      }
    },
  };
}
