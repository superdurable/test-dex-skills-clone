import { openGymApplication } from "./application.js";
import type { GymController } from "./controller.js";
import { validateMember, validatePatch } from "./model.js";

const USAGE = `Usage: npm run gym -- <command>
  worker
  join <gym-id> [request-id]
  status <gym-id>
  register <gym-id> <card> <details-json> [request-id]
  lookup <gym-id> <card>
  update <gym-id> <card> <patch-json> [request-id]
  check-in <gym-id> <card> [request-id]
  check-ins <gym-id> [cursor]
  leave <gym-id>

Set DEX_SERVER_ADDRESS to the local Dex gRPC address.`;

function required(value: string | undefined, label: string): string {
  if (value === undefined || value.length === 0) throw new TypeError(`Missing ${label}`);
  return value;
}

async function runCommand(controller: GymController, command: string, args: string[]): Promise<unknown> {
  const [gymIdArg, cardOrCursor, payloadOrRequestId, requestId] = args;
  const gymId = required(gymIdArg, "gym ID");
  switch (command) {
    case "join": return controller.joinGym(gymId, cardOrCursor);
    case "status": return controller.status(gymId);
    case "register": {
      const card = required(cardOrCursor, "card number");
      const details = JSON.parse(required(payloadOrRequestId, "member details JSON")) as unknown;
      if (typeof details !== "object" || details === null || Array.isArray(details)) {
        throw new TypeError("Member details must be a JSON object");
      }
      return controller.registerMember(gymId, card, validateMember({ ...details, cardNumber: card }), requestId);
    }
    case "lookup": return controller.lookupMember(gymId, required(cardOrCursor, "card number"));
    case "update": {
      const patch = validatePatch(JSON.parse(required(payloadOrRequestId, "member patch JSON")));
      return controller.updateMember(gymId, required(cardOrCursor, "card number"), patch, requestId);
    }
    case "check-in": return controller.checkIn(gymId, required(cardOrCursor, "card number"), payloadOrRequestId);
    case "check-ins": return controller.readCheckIns(gymId, cardOrCursor);
    case "leave": return controller.leaveGym(gymId);
    default: throw new TypeError(`Unknown command ${command}\n${USAGE}`);
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === "--help" || command === "help") {
    console.log(USAGE);
    return;
  }

  const serverAddress = required(process.env.DEX_SERVER_ADDRESS, "DEX_SERVER_ADDRESS");
  if (command === "worker") {
    const shutdown = new Promise<void>(resolve => {
      process.once("SIGTERM", () => resolve());
      process.once("SIGINT", () => resolve());
    });
    const app = await openGymApplication(serverAddress, true);
    try {
      console.error(`Gym Worker ready (PID ${process.pid})`);
      await shutdown;
    } finally {
      await app.close();
    }
    return;
  }

  const app = await openGymApplication(serverAddress, false);
  try {
    console.log(JSON.stringify(await runCommand(app.controller, command, args), null, 2));
  } finally {
    await app.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Error) console.error(`${error.name}: ${error.message}`);
  else console.error(error);
  process.exitCode = 1;
}
