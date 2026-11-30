# Prescription reminders

Install with `npm ci` and build with `npm run build` (the released Dex SDK supports Node 22 or 24). Start `dexcli dev --open=false --connectors-mcp=false`, then use the address it prints:

```js
import { createController } from './dist/controller.js';
const controller = await createController('127.0.0.1:8801');
await controller.start({ prescriptionId: 'rx-123', phone: '+15550123', firstReminder: '2026-12-01 09:00 Europe/Berlin' });
console.log(await controller.read('rx-123'));
await controller.refill('rx-123'); // or controller.stop('rx-123')
await controller.close();
```

One stable Flow ID belongs to each prescription ID. Start retries must use the same prescription data. `read` may return undefined while the first Step initializes. The first accepted ending wins. Times use the exact `YYYY-MM-DD HH:mm IANA/Zone` format; invalid zones, nonexistent times, and ambiguous fall-back times are considered unreadable. The next delay is 72 elapsed hours after the preceding send commits. The SMS function is a fixed-result stub: a real gateway must persistently deduplicate the reference supplied to it and honor its timeout and cancellation signal. Retries of a send reuse its reference and increment the count only on successful completion.

## Limits

This is a demonstration, not a complete guarantee of the requested behavior. The released SDK's Timer is relative to registration. The first delay is computed from Flow start, so worker or initialization delay shifts the first reminder later than the chosen instant. The three-day delay also starts when the subsequent wait is registered. A mechanism for durable absolute deadlines is needed to meet exact scheduling.

The ending RPC and send use the same lock. A successful ending prevents later sends, but a refill or STOP arriving while the gateway call is in flight cannot retract a message already sent; the RPC retries lock conflicts and is accepted after that call. Enforcing no message after the actual external event requires coordination at the gateway (for example an atomic suppression check and send) and a trustworthy event-ingestion boundary. In addition, an uncertain gateway timeout followed by an ending creates a possible discrepancy between the count of successful responses and messages actually delivered; accurate reconciliation requires a gateway status lookup by reference. The fixed stub cannot validate these gateway behaviors. Send retries are bounded to one day; a persistent gateway failure requires operator recovery.
