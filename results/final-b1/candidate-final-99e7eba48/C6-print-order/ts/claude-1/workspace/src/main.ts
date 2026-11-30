import { OrderController } from "./controller.js";

const controller = await OrderController.create(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
try {
  const orderId = `demo-${process.pid}`;
  await controller.startOrder({
    orderId,
    photos: [
      { photoId: "p1", printSize: "10x15", paperType: "glossy" },
      { photoId: "p2", printSize: "20x30", paperType: "matte" },
      { photoId: "p3", printSize: "13x18", paperType: "glossy" },
    ],
  });
  console.log(JSON.stringify(await controller.getOrder(orderId)));
  console.log(JSON.stringify(await controller.waitUntilFinished(orderId, 60_000), null, 2));
} finally {
  await controller.stop();
}
