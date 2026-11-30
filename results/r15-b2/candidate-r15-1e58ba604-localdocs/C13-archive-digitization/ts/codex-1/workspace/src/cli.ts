import { FlowNotFoundError } from "@superdurable/dex";
import { ArchiveController } from "./controller.js";
import { openRuntime } from "./runtime.js";

async function main(args: string[]): Promise<void> {
  const [command, collectionId, count] = args;
  const isStart = command === "start" && args.length === 3;
  const isAction = (command === "stop" || command === "status") && args.length === 2;
  if (!collectionId || (!isStart && !isAction)) {
    throw new Error("Usage: archive start <collection-id> <box-count> | archive stop <collection-id> | archive status <collection-id>");
  }

  const { flow, client, cache } = openRuntime();
  const controller = new ArchiveController(client, flow);
  try {
    const result = isStart
      ? await controller.start({ collectionId, boxCount: Number(count) })
      : command === "stop"
        ? await controller.stop(collectionId)
        : await controller.status(collectionId);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
    cache.close();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof FlowNotFoundError
    ? "Digitization not found"
    : error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
}
