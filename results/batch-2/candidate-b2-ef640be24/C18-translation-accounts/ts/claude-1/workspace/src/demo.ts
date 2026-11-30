import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TranslationController } from "./controller.js";

// Usage: node dist/demo.js [serverAddress]
const serverAddress = process.argv[2] ?? process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

async function until<T>(what: string, read: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  for (let waited = 0; waited < timeoutMs; waited += 500) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const controller = await TranslationController.start(serverAddress, await mkdtemp(join(tmpdir(), "translation-cache-")));
try {
  const number = await controller.submitDocument({ customerId: "customer-1", documentRef: "docs/contract.pdf", targetLanguage: "de" });
  console.log("submitted", number);
  console.log("done", await until("translation", async () => {
    const view = await controller.getTranslation(number);
    return view?.status === "translated" ? view : undefined;
  }));
  console.log("loads", await controller.getAccountLoads());

  const account = Number((await controller.getTranslation(number))?.account?.split("-").pop());
  console.log("close intake", await controller.closeAccountIntake(account));
  await until("account closed", async () =>
    (await controller.getAccountLoads())[account]?.intake === "closed" ? true : undefined);
  console.log("loads after close", await controller.getAccountLoads());

  const second = await controller.submitDocument({ customerId: "customer-1", documentRef: "docs/second.pdf", targetLanguage: "fr" });
  await until("second translation", async () =>
    (await controller.getTranslation(second))?.status === "translated" ? true : undefined);
  console.log("reopened and translated", second, await controller.getAccountLoads());
} finally {
  await controller.stop();
}
