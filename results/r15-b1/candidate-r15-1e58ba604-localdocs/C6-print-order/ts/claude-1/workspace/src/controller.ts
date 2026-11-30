// Minimal controller. Usage (env DEX_FLOW_SERVICE_ADDRESS, DEX_TEST_SERVICES_URL):
//   node --import tsx src/controller.ts serve           run the worker
//   node --import tsx src/controller.ts submit order.json   start an order (JSON: {orderNumber, photos:[...]})
//   node --import tsx src/controller.ts status <orderNumber> status + packing summary
// The same functions are exported for programmatic use.
import { readFileSync } from "node:fs";
import { Client, IdReusePolicy } from "@superdurable/dex";
import { startApplication } from "./app.js";
import { OrderFlow, orderStatus, packingSummary, parseOrder, type OrderStatus, type PackingSummary, type PrintOrder } from "./order-flow.js";

/** User action: submit an order. The order number is the Flow ID and the start request ID, so a repeated submit never renders twice. */
export async function submitOrder(client: Client, flow: OrderFlow, order: PrintOrder): Promise<string> {
  const valid = parseOrder(order);
  return client.startFlow(flow, valid.orderNumber, valid, {
    requestId: `submit-${valid.orderNumber}`,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
  });
}

/** Read: is the order still rendering or ready (or failed), and its packing summary once ready. */
export async function getOrder(client: Client, flow: OrderFlow, orderNumber: string): Promise<{
  status: OrderStatus | undefined; packingSummary?: PackingSummary;
}> {
  const [status, summary] = await client.getAttributes(orderNumber, orderStatus, packingSummary);
  return { status: status as OrderStatus | undefined, ...(summary ? { packingSummary: summary } : {}) };
}

async function main(): Promise<void> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const renderUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!renderUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
  const [cmd, arg] = process.argv.slice(2);
  const app = await startApplication(serverAddress, renderUrl);
  if (cmd === "serve") {
    process.once("SIGTERM", () => void app.stop().then(() => process.exit(0)));
    process.once("SIGINT", () => void app.stop().then(() => process.exit(0)));
    return; // keep the worker running
  }
  try {
    if (cmd === "submit") {
      const order = JSON.parse(readFileSync(arg!, "utf8"));
      console.log(JSON.stringify({ runId: await submitOrder(app.client, app.orderFlow, order) }));
    } else if (cmd === "status") {
      console.log(JSON.stringify(await getOrder(app.client, app.orderFlow, arg!), null, 2));
    } else {
      console.error("usage: serve | submit <order.json> | status <orderNumber>");
      process.exitCode = 2;
    }
  } finally {
    await app.stop();
  }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
