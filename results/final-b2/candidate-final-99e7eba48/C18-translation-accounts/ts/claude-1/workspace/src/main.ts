import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranslationController } from "./application.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const app = await TranslationController.start({
  serverAddress,
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "translation-cache-")),
});
try {
  const { submissionNumber } = await app.submitDocument({ customerId: "customer-7", documentText: "Hello", targetLanguage: "de" });
  console.log("submitted", submissionNumber);
  console.log(await app.waitForTranslation(submissionNumber, 60_000));
  console.log(await app.getAccountViews());
  for (let n = 0; n < 4; n++) console.log("close", n, await app.closeAccountIntake(n));
} finally {
  await app.stop();
}
