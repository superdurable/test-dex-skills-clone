import { resolve } from "node:path";
import { Registry } from "@superdurable/dex";
import { CatalogServices } from "./catalog.js";
import { CatalogMigration } from "./migration.js";
import { ExportSpool } from "./spool.js";

export function migrationRuntime() {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the catalog services base URL");
  const baseUrl = new URL(servicesUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
  }

  const dataDirectory = resolve(process.env.MIGRATION_DATA_DIR ?? ".data");
  const spoolDirectory = resolve(dataDirectory, "spool");
  const flow = new CatalogMigration(new CatalogServices(baseUrl), new ExportSpool(spoolDirectory));
  const registry = new Registry([flow]);

  return {
    flow,
    registry,
    spoolDirectory,
    dataDirectory,
    serverAddress: process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
  };
}
