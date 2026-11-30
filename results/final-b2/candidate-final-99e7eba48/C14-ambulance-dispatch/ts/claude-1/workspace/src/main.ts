import { DispatchController } from "./controller.js";
import { createFixedServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const incidentNumber = process.argv[2] ?? `demo-${process.pid}`;

const controller = await DispatchController.start(serverAddress, createFixedServices());
try {
  await controller.reportIncident({ incidentNumber, address: "12 Canal Street, Springfield" });
  await controller.reportIncident({ incidentNumber, address: "12 Canal Street, Springfield" }); // repeat is harmless
  const outcome = await controller.waitForOutcome(incidentNumber, 60_000);
  console.log(JSON.stringify({ outcome, view: await controller.getIncident(incidentNumber) }, null, 2));
} finally {
  await controller.stop();
}
