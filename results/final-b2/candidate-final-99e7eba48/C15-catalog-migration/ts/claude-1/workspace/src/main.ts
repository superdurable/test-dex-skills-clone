import { MigrationController } from "./controller.js";
import { fakeNewCatalog, fakeOldCatalogExport } from "./services.js";

const server = process.env.DEX_SERVER_ADDRESS ?? process.argv[2];
if (!server) throw new Error("Pass the Dex Server address printed by `dexcli dev` (arg or DEX_SERVER_ADDRESS)");

const controller = await MigrationController.create(server, "./.blob-cache", fakeOldCatalogExport(), fakeNewCatalog());
try {
  const number = Number(process.env.MIGRATION_NUMBER ?? 1);
  await controller.startMigration(number, "branch-central");
  console.log("progress", await controller.getProgress(number));
  console.log("report", await controller.getFinalReport(number, 120_000));
  console.log("progress", await controller.getProgress(number));
} finally {
  await controller.stop();
}
