import { MeterController } from "./controller.ts";

const controller = await MeterController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
try {
  // A burst of 50 readings, plus a resent reading and a second meter.
  const burst = Array.from({ length: 50 }, (_, i) => ({ meterId: "m-1", sequence: i + 1, volume: 3 }));
  // Readings of one meter arrive one after another, as the gateway delivers them.
  const results: string[] = [];
  for (const r of [...burst.slice(0, 5), burst[4]!, ...burst.slice(5), { meterId: "m-2", sequence: 1, volume: 1 }]) {
    results.push(await controller.ingestReading(r));
  }
  console.log("ingested:", results.length, "(one repeat of #5 is absorbed by its request ID)");
  console.log("progress m-1:", await controller.getProgress("m-1"));
  console.log("m-1 idle:", await controller.waitUntilIdle("m-1", 60_000));
  console.log("final progress:", await controller.getProgress("m-1"));
} finally {
  await controller.stop();
}
