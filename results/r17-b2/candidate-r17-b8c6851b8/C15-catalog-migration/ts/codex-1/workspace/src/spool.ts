import { createHash, randomUUID } from "node:crypto";
import { link, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ExportPage } from "./catalog.js";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export class ExportSpool {
  constructor(private readonly directory: string) {}

  private path(runId: string, pageNumber: number): string {
    const runKey = createHash("sha256").update(runId).digest("hex");
    return join(this.directory, `${runKey}.${pageNumber}.json`);
  }

  private async load(path: string): Promise<ExportPage> {
    return JSON.parse(await readFile(path, "utf8")) as ExportPage;
  }

  async read(runId: string, pageNumber: number): Promise<ExportPage> {
    return this.load(this.path(runId, pageNumber));
  }

  async getOrSave(runId: string, pageNumber: number, fetchPage: () => Promise<ExportPage>): Promise<ExportPage> {
    const path = this.path(runId, pageNumber);
    const page = await this.load(path).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
      return undefined;
    });
    if (page) {
      await this.syncDirectory();
      return page;
    }

    const fetched = await fetchPage();
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(fetched));
        await file.sync();
      } finally {
        await file.close();
      }

      // A slow attempt may overlap its retry. Only the first complete file wins.
      let saved = fetched;
      try {
        await link(temporary, path);
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
        saved = await this.load(path);
      }
      await this.syncDirectory();
      return saved;
    } finally {
      await unlink(temporary);
    }
  }

  private async syncDirectory(): Promise<void> {
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
