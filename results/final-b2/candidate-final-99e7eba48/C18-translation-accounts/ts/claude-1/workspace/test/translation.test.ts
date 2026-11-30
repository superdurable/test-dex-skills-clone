import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { TranslationController } from "../src/application.js";
import { MAX_RUNNING_PER_ACCOUNT, accountNumberForCustomer } from "../src/config.js";
import type { VendorService } from "../src/vendor.js";

/** Vendor whose jobs finish only after the test opens the gate. */
class GatedVendor implements VendorService {
  private open: () => void = () => {};
  private gate = new Promise<void>((resolve) => (this.open = resolve));
  public submitted = 0;
  public release(): void {
    this.open();
  }
  public async submitDocument(accountNumber: number, key: string): Promise<{ jobId: string }> {
    this.submitted++;
    return { jobId: `${accountNumber}-${key}` };
  }
  public async checkJob(_a: number, jobId: string): Promise<{ done: boolean; translatedText?: string }> {
    await this.gate;
    return { done: true, translatedText: `done ${jobId}` };
  }
}

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
let directory: string;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "translation-test-"));
});
after(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function until<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await read();
      if (ok(value)) return value;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test("an account runs at most 25 documents and keeps the rest waiting", async () => {
  const vendor = new GatedVendor();
  const app = await TranslationController.start({ serverAddress, blobCacheDirectory: directory, vendor });
  try {
    const customerId = `customer-${randomUUID()}`;
    const account = accountNumberForCustomer(customerId);
    const numbers: string[] = [];
    for (let i = 0; i < MAX_RUNNING_PER_ACCOUNT + 3; i++) {
      numbers.push((await app.submitDocument({ customerId, documentText: `doc ${i}`, targetLanguage: "de" })).submissionNumber);
    }
    const view = await until(
      "25 translating and 3 waiting",
      () => app.getAccountView(account),
      (v) => v.translating === MAX_RUNNING_PER_ACCOUNT && v.waiting === 3,
    );
    assert.equal(view.state, "open");
    vendor.release();
    for (const number of numbers) {
      const done = await app.waitForTranslation(number, 60_000);
      assert.equal(done.status, "translated");
      assert.equal(done.accountNumber, account);
    }
    await until("account drained", () => app.getAccountView(account), (v) => v.translating === 0 && v.waiting === 0);
  } finally {
    vendor.release();
    await app.stop();
  }
});

test("closing intake lets running documents finish, returns waiting ones, and a later document reopens the account", async () => {
  const vendor = new GatedVendor();
  const app = await TranslationController.start({ serverAddress, blobCacheDirectory: directory, vendor });
  try {
    const customerId = `customer-${randomUUID()}`;
    const account = accountNumberForCustomer(customerId);
    const first = (await app.submitDocument({ customerId, documentText: "a", targetLanguage: "fr" })).submissionNumber;
    await until("first translating", () => app.getAccountView(account), (v) => v.translating === 1);
    assert.deepEqual(await app.closeAccountIntake(account), { closing: true });
    await until("closing", () => app.getAccountView(account), (v) => v.state === "closing");
    // Sent while closing: refused, waits for its own re-offer.
    const second = (await app.submitDocument({ customerId, documentText: "b", targetLanguage: "fr" })).submissionNumber;
    await until("second waits to re-offer", () => app.getTranslation(second), (v) => v.status === "waiting-to-reoffer");
    vendor.release();
    assert.equal((await app.waitForTranslation(first, 60_000)).status, "translated");
    await until("account shut down", () => app.getAccountView(account), (v) => v.state === "closed");
    // Skip the one-minute re-offer delay; the offer opens the account again.
    await until("skip re-offer delay", async () => {
      await app.skipReofferDelay(second);
      return true;
    }, Boolean, 30_000);
    assert.equal((await app.waitForTranslation(second, 60_000)).status, "translated");
  } finally {
    vendor.release();
    await app.stop();
  }
});

test("a full waiting list refuses new documents, which wait to be offered again", async () => {
  const vendor = new GatedVendor();
  const app = await TranslationController.start({ serverAddress, blobCacheDirectory: directory, vendor });
  try {
    const customerId = `customer-${randomUUID()}`;
    const account = accountNumberForCustomer(customerId);
    const numbers: string[] = [];
    for (let i = 0; i < 530; i++) {
      numbers.push((await app.submitDocument({ customerId, documentText: `doc ${i}`, targetLanguage: "de" })).submissionNumber);
    }
    await until(
      "25 translating, 500 waiting",
      () => app.getAccountView(account),
      (v) => v.translating === 25 && v.waiting === 500,
      120_000,
    );
    const refused = await Promise.all(numbers.map((n) => app.getTranslation(n)));
    assert.equal(refused.filter((t) => t.status === "waiting-to-reoffer").length, 5);
    vendor.release();
    for (const number of numbers.slice(0, 25)) await app.waitForTranslation(number, 60_000);
  } finally {
    vendor.release();
    await app.stop();
  }
});
