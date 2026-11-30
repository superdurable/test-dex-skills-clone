import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchController } from "./controller.js";
import { createFakeServices } from "./fakes.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const incidentNumber = process.argv[2] ?? `INC-${process.pid}`;

const directory = await mkdtemp(join(tmpdir(), "dispatch-"));
const services = createFakeServices();
const controller = await DispatchController.start(services, serverAddress, directory);
try {
  await controller.reportIncident(incidentNumber, "1 Main Street, Springfield");
  console.log("started", await controller.getIncident(incidentNumber));
  console.log("final", JSON.stringify(await controller.waitForIncident(incidentNumber, 60_000), null, 2));
  await new Promise((r) => setTimeout(r, 500));
  console.log("calls", services.calls);
  console.log("dispatched references", [...services.dispatched.keys()]);
} finally {
  await controller.stop();
  await rm(directory, { recursive: true, force: true });
}
